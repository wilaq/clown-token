#!/usr/bin/env node
// Rehearsal step D verify: after the orchestrator reinstalled the source
// canister onto the rust ICRC-3 ledger, prove EVERY holder's balance matches
// the authoritative pre-upgrade snapshot, the total supply matches, the logo
// survived, and the ICRC-3 surface is present. This is the full off-chain
// gate (the orchestrator's own verify_phase only samples 100). Reads
// out/pre_upgrade_state.json. Writes out/post_migration_report.json.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log, loadJson } from "./lib/io.mjs";
import { createPool } from "./lib/pool.mjs";
import { writeFileSync } from "node:fs";

const rustIdl = ({ IDL }) => {
  const Sub = IDL.Vec(IDL.Nat8);
  const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Sub) });
  const Value = IDL.Variant({ Nat: IDL.Nat, Int: IDL.Int, Text: IDL.Text, Blob: IDL.Vec(IDL.Nat8) });
  const MigrationPhase = IDL.Variant({ Loading: IDL.Null, Locked: IDL.Null });
  const TransferArg = IDL.Record({
    from_subaccount: IDL.Opt(Sub),
    to: Account,
    amount: IDL.Nat,
    fee: IDL.Opt(IDL.Nat),
    memo: IDL.Opt(IDL.Vec(IDL.Nat8)),
    created_at_time: IDL.Opt(IDL.Nat64),
  });
  const TransferError = IDL.Variant({
    BadFee: IDL.Record({ expected_fee: IDL.Nat }),
    BadBurn: IDL.Record({ min_burn_amount: IDL.Nat }),
    InsufficientFunds: IDL.Record({ balance: IDL.Nat }),
    TooOld: IDL.Null,
    CreatedInFuture: IDL.Record({ ledger_time: IDL.Nat64 }),
    Duplicate: IDL.Record({ duplicate_of: IDL.Nat }),
    TemporarilyUnavailable: IDL.Null,
    GenericError: IDL.Record({ error_code: IDL.Nat, message: IDL.Text }),
  });
  const Result = IDL.Variant({ Ok: IDL.Null, Err: IDL.Text });
  return IDL.Service({
    icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
    icrc1_balance_of: IDL.Func([Account], [IDL.Nat], ["query"]),
    icrc1_symbol: IDL.Func([], [IDL.Text], ["query"]),
    icrc1_metadata: IDL.Func([], [IDL.Vec(IDL.Tuple(IDL.Text, Value))], ["query"]),
    icrc3_supported_block_types: IDL.Func([], [IDL.Vec(IDL.Record({ block_type: IDL.Text, url: IDL.Text }))], ["query"]),
    // CLOWN migration surface (rust patch).
    is_paused: IDL.Func([], [IDL.Bool], ["query"]),
    migration_phase: IDL.Func([], [MigrationPhase], ["query"]),
    set_paused: IDL.Func([IDL.Bool], [Result], []),
    import_balances: IDL.Func([IDL.Vec(IDL.Tuple(Account, IDL.Nat))], [Result], []),
    icrc1_transfer: IDL.Func([TransferArg], [IDL.Variant({ Ok: IDL.Nat, Err: TransferError })], []),
  });
};

async function main() {
  const pre = loadJson("out/pre_upgrade_state.json");
  const id = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1", "local");
  const ledger = Actor.createActor(rustIdl, { agent: await localAgent(id), canisterId });
  // Default identity is a controller of the canister (it created icrc1 in 09)
  // so it can simulate the SNS / DAO calling set_paused(false) as proposal #3.
  const controller = Actor.createActor(rustIdl, {
    agent: await localAgent(loadDfxIdentity("default")),
    canisterId,
  });

  const report = { canister_id: canisterId.toText(), checks: {}, mismatches: [] };

  // 1) every holder balance matches the pre-upgrade snapshot
  const pool = createPool(100);
  const entries = Object.entries(pre.balances).filter(([, b]) => b !== "0");
  let checked = 0;
  await Promise.all(entries.map(([principal, expected]) => pool.run(async () => {
    const actual = await ledger.icrc1_balance_of({ owner: Principal.fromText(principal), subaccount: [] });
    if (actual.toString() !== expected) report.mismatches.push({ principal, expected, actual: actual.toString() });
    if (++checked % 100 === 0) log(`[post] verified ${checked}/${entries.length}`);
  })));
  report.holders_checked = entries.length;
  report.checks.balances_match = report.mismatches.length === 0;

  // 2) supply matches
  const supply = await ledger.icrc1_total_supply();
  report.new_total_supply = supply.toString();
  report.checks.supply_matches = supply.toString() === pre.total_supply;

  // 3) logo survived
  const metadata = await ledger.icrc1_metadata();
  report.checks.logo_present = metadata.some(([k]) => k === "icrc1:logo");

  // 4) it really is the rust ICRC-3 ledger
  let icrc3 = [];
  try { icrc3 = await ledger.icrc3_supported_block_types(); } catch {}
  report.checks.icrc3_present = icrc3.length > 0;
  report.checks.symbol_ok = (await ledger.icrc1_symbol()) === "CLOWN";

  // 5) migration locked + paused (the orchestrator's finalize_migration ran)
  report.checks.is_paused_true = (await ledger.is_paused()) === true;
  const phase = await ledger.migration_phase();
  report.checks.migration_locked = "Locked" in phase;
  report.migration_phase = Object.keys(phase)[0];

  // 6) one-way Lock proof: import_balances now traps for everyone, even the
  // orchestrator. Trying a 0-row import should return Err (Loading gate failed).
  let lockedOk = false;
  try {
    const r = await ledger.import_balances([]);
    lockedOk = "Err" in r;
    report.import_after_lock = r;
  } catch (e) {
    lockedOk = true; // trap is also an acceptable failure mode
    report.import_after_lock = { trapped: String(e?.message || e) };
  }
  report.checks.import_locked = lockedOk;

  // 7) pause gate proof: a transfer while paused must Err with TemporarilyUnavailable.
  const someHolder = entries.find(([, b]) => BigInt(b) > 1_000_000n);
  let pauseRejectsTransfer = false;
  if (someHolder) {
    try {
      const minterPrin = id.getPrincipal();
      const tx = await ledger.icrc1_transfer({
        from_subaccount: [],
        to: { owner: minterPrin, subaccount: [] },
        amount: 1_000n, fee: [], memo: [], created_at_time: [],
      });
      pauseRejectsTransfer = "Err" in tx && "TemporarilyUnavailable" in tx.Err;
      report.transfer_while_paused = tx;
    } catch (e) {
      pauseRejectsTransfer = false;
      report.transfer_while_paused = { unexpected_throw: String(e?.message || e) };
    }
  }
  report.checks.paused_rejects_transfer = pauseRejectsTransfer;

  // 8) simulate SNS proposal #3: controller calls set_paused(false).
  const unpauseResult = await controller.set_paused(false);
  report.unpause_result = unpauseResult;
  report.checks.unpause_ok = "Ok" in unpauseResult && (await ledger.is_paused()) === false;

  // 9) post-unpause, a real transfer between two existing holders succeeds.
  // Pick a holder with enough balance, transfer 1000 units to a known principal.
  let transferAfterUnpauseOk = false;
  if (someHolder && report.checks.unpause_ok) {
    const [srcPrin] = someHolder;
    const srcIdentity = loadDfxIdentityForPrincipal(srcPrin);
    if (srcIdentity) {
      const srcActor = Actor.createActor(rustIdl, {
        agent: await localAgent(srcIdentity),
        canisterId,
      });
      const dstPrin = id.getPrincipal();
      try {
        const tx = await srcActor.icrc1_transfer({
          from_subaccount: [],
          to: { owner: dstPrin, subaccount: [] },
          amount: 1_000n, fee: [], memo: [], created_at_time: [],
        });
        transferAfterUnpauseOk = "Ok" in tx;
        report.transfer_after_unpause = tx;
      } catch (e) {
        report.transfer_after_unpause = { threw: String(e?.message || e) };
      }
    } else {
      report.transfer_after_unpause = { skipped: "no dfx identity for any pre-snapshot holder; checking minter→alice instead" };
      // Fall back: minter is the genesis holder we loaded into the original
      // ledger, and it's a known dfx identity.
      try {
        const minterActor = Actor.createActor(rustIdl, { agent: await localAgent(id), canisterId });
        const alice = loadDfxIdentity("alice").getPrincipal();
        const tx = await minterActor.icrc1_transfer({
          from_subaccount: [],
          to: { owner: alice, subaccount: [] },
          amount: 1_000n, fee: [], memo: [], created_at_time: [],
        });
        transferAfterUnpauseOk = "Ok" in tx;
        report.transfer_after_unpause_fallback = tx;
      } catch (e) {
        report.transfer_after_unpause_fallback = { threw: String(e?.message || e) };
      }
    }
  }
  report.checks.transfer_after_unpause = transferAfterUnpauseOk;

  const pass = Object.values(report.checks).every(Boolean);
  report.pass = pass;
  writeFileSync(
    "out/post_migration_report.json",
    JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2),
  );
  log(`-> out/post_migration_report.json`);
  console.log(`[post-migration] ${pass ? "PASS" : "FAIL"} ` +
    `balances=${report.checks.balances_match} supply=${report.checks.supply_matches} ` +
    `logo=${report.checks.logo_present} icrc3=${report.checks.icrc3_present} ` +
    `paused=${report.checks.is_paused_true} locked=${report.checks.migration_locked} ` +
    `import_locked=${report.checks.import_locked} pause_rejects=${report.checks.paused_rejects_transfer} ` +
    `unpause=${report.checks.unpause_ok} xfer_ok=${report.checks.transfer_after_unpause} ` +
    `holders=${report.holders_checked} mismatches=${report.mismatches.length}`);
  process.exit(pass ? 0 : 1);
}

// Best-effort reverse lookup of a dfx identity for a principal (so we can
// sign a post-unpause transfer as a real holder). Iterates known identities
// from `dfx identity list` and matches their principal. Returns null if none.
function loadDfxIdentityForPrincipal(targetText) {
  const candidates = ["alice", "bob", "carol", "dave", "erin", "frankid", "gina", "hank", "ivan", "judy"];
  for (const name of candidates) {
    try {
      const idn = loadDfxIdentity(name);
      if (idn.getPrincipal().toText() === targetText) return idn;
    } catch { /* identity not available */ }
  }
  return null;
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
