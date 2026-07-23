#!/usr/bin/env node
// Rehearsal step D verify: after the orchestrator reinstalled the source
// canister onto the rust ICRC-3 ledger, prove EVERY holder's balance matches
// the authoritative pre-upgrade snapshot, the total supply matches, the logo
// survived, and the ICRC-3 surface is present. This is the full off-chain
// gate (the orchestrator's own verify_phase only samples 100). Reads
// out/pre_upgrade_state.json. Writes out/post_migration_report.json.

import { Actor } from "@dfinity/agent";
import { IDL } from "@dfinity/candid";
import { Principal } from "@dfinity/principal";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log, loadJson } from "./lib/io.mjs";
import { createPool } from "./lib/pool.mjs";
import { writeFileSync, existsSync, readFileSync } from "node:fs";

// ICRC-3 wire types. ICRC3Value is recursive (Map can hold ICRC3Value), so we
// declare it lazily via IDL.Rec(). GetBlocksArg / BlockWithId match the
// rust ledger's `icrc3_get_blocks` shape; ArchivedBlocks holds the forwarding
// callback the rust ledger uses to delegate ranges to external archives.
//
// The callback annotation is intentionally `query`, not `composite_query`:
// the rust ledger's ledger.did declares it as `query`, and the rust archive
// canister exposes its `icrc3_get_blocks` as `query` (not composite). The
// bridge IS composite_query but is reachable via the standard query path too
// (the IC dispatcher honors composite queries called from external ingress).
function icrc3Types(IDL) {
  const Value = IDL.Rec();
  Value.fill(
    IDL.Variant({
      Blob: IDL.Vec(IDL.Nat8),
      Text: IDL.Text,
      Nat: IDL.Nat,
      Int: IDL.Int,
      Array: IDL.Vec(Value),
      Map: IDL.Vec(IDL.Tuple(IDL.Text, Value)),
    }),
  );
  const GetBlocksArg = IDL.Record({ start: IDL.Nat, length: IDL.Nat });
  const BlockWithId = IDL.Record({ id: IDL.Nat, block: Value });
  const GetBlocksResult = IDL.Rec();
  const ArchivedBlocks = IDL.Record({
    args: IDL.Vec(GetBlocksArg),
    callback: IDL.Func([IDL.Vec(GetBlocksArg)], [GetBlocksResult], [
      "query",
    ]),
  });
  GetBlocksResult.fill(
    IDL.Record({
      log_length: IDL.Nat,
      blocks: IDL.Vec(BlockWithId),
      archived_blocks: IDL.Vec(ArchivedBlocks),
    }),
  );
  const ArchiveInfo = IDL.Record({
    canister_id: IDL.Principal,
    start: IDL.Nat,
    end: IDL.Nat,
  });
  const GetArchivesArgs = IDL.Record({ from: IDL.Opt(IDL.Principal) });
  return { Value, GetBlocksArg, GetBlocksResult, ArchiveInfo, GetArchivesArgs };
}

const rustIdl = ({ IDL }) => {
  const Sub = IDL.Vec(IDL.Nat8);
  const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Sub) });
  const Value = IDL.Variant({ Nat: IDL.Nat, Int: IDL.Int, Text: IDL.Text, Blob: IDL.Vec(IDL.Nat8) });
  const MigrationPhase = IDL.Variant({ Loading: IDL.Null, Locked: IDL.Null });
  const icrc3 = icrc3Types(IDL);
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
    // ICRC-2 surface — required by the ICRC-2 spec; the patched rust ledger
    // inherits these from dfinity's upstream and our patches don't gate them
    // beyond the standard transfer-class `paused` flag (cleared by proposal #3).
    icrc2_approve: IDL.Func(
      [IDL.Record({
        from_subaccount: IDL.Opt(Sub),
        spender: Account,
        amount: IDL.Nat,
        expected_allowance: IDL.Opt(IDL.Nat),
        expires_at: IDL.Opt(IDL.Nat64),
        fee: IDL.Opt(IDL.Nat),
        memo: IDL.Opt(IDL.Vec(IDL.Nat8)),
        created_at_time: IDL.Opt(IDL.Nat64),
      })],
      [IDL.Variant({
        Ok: IDL.Nat,
        Err: IDL.Variant({
          BadFee: IDL.Record({ expected_fee: IDL.Nat }),
          InsufficientFunds: IDL.Record({ balance: IDL.Nat }),
          AllowanceChanged: IDL.Record({ current_allowance: IDL.Nat }),
          Expired: IDL.Record({ ledger_time: IDL.Nat64 }),
          TooOld: IDL.Null,
          CreatedInFuture: IDL.Record({ ledger_time: IDL.Nat64 }),
          Duplicate: IDL.Record({ duplicate_of: IDL.Nat }),
          TemporarilyUnavailable: IDL.Null,
          GenericError: IDL.Record({ error_code: IDL.Nat, message: IDL.Text }),
        }),
      })],
      [],
    ),
    icrc2_allowance: IDL.Func(
      [IDL.Record({ account: Account, spender: Account })],
      [IDL.Record({ allowance: IDL.Nat, expires_at: IDL.Opt(IDL.Nat64) })],
      ["query"],
    ),
    // ICRC-3 archive surface. Both icrc3_get_blocks and icrc3_get_archives on
    // the rust ledger are declared as `query` (not composite_query) per
    // ledger.did, so we annotate likewise to use the regular query ingress.
    icrc3_get_blocks: IDL.Func([IDL.Vec(icrc3.GetBlocksArg)], [icrc3.GetBlocksResult], ["query"]),
    icrc3_get_archives: IDL.Func([icrc3.GetArchivesArgs], [IDL.Vec(icrc3.ArchiveInfo)], ["query"]),
  });
};

// REHEARSAL=1 enables the MUTATING sections: simulated proposal-#3 unpause,
// real transfers between rehearsal identities, and the icrc2 approve smoke.
// WITHOUT it (the mainnet default) this script is strictly READ-ONLY plus
// two harmless negative probes (an import_balances that must be rejected and
// a transfer that must bounce off the pause gate). On mainnet, unpausing is
// its own deliberate operator step — never part of a verifier.
const REHEARSAL = process.env.REHEARSAL === "1";

// Expected-balance source:
//   default              out/pre_upgrade_state.json  (rehearsal 10a snapshot;
//                        owner-only keys)
//   AUDIT_EXPORT=<path>  a scripts/13a audit export (owner + subaccount rows —
//                        the mainnet format; exported under the freeze)
function loadExpectedEntries() {
  const auditPath = process.env.AUDIT_EXPORT;
  if (auditPath) {
    const exp = JSON.parse(readFileSync(auditPath, "utf8"));
    return exp.entries.map((r) => ({
      owner: r.owner,
      subaccount: r.subaccount, // hex string or null
      expected: r.balance,
    }));
  }
  const pre = loadJson("out/pre_upgrade_state.json");
  return Object.entries(pre.balances)
    .filter(([, b]) => b !== "0")
    .map(([owner, expected]) => ({ owner, subaccount: null, expected }));
}

function expectedSupplyFromInputs() {
  const auditPath = process.env.AUDIT_EXPORT;
  if (auditPath) {
    const exp = JSON.parse(readFileSync(auditPath, "utf8"));
    return exp.sum; // Σ balances under the freeze == supply (13a asserts this upstream)
  }
  return loadJson("out/pre_upgrade_state.json").total_supply;
}

async function main() {
  const id = loadDfxIdentity(process.env.IDENTITY || "minter");
  // SOURCE_CANISTER_NAME defaults to "icrc1" for the existing rehearsal but
  // can be overridden (e.g. "mock_source_clown") for the synthetic-history
  // profile. Matches the override in 02b_deploy_orchestrator.mjs.
  const sourceName = process.env.SOURCE_CANISTER_NAME || "icrc1";
  const canisterId = dfxCanisterId(sourceName);
  const ledger = Actor.createActor(rustIdl, { agent: await localAgent(id), canisterId });

  const report = { canister_id: canisterId.toText(), rehearsal: REHEARSAL, checks: {}, mismatches: [] };

  // 1) every holder balance matches the frozen snapshot / audit export
  const pool = createPool(100);
  const entries = loadExpectedEntries();
  let checked = 0;
  await Promise.all(entries.map(({ owner, subaccount, expected }) => pool.run(async () => {
    const sub = subaccount ? [Array.from(Buffer.from(subaccount, "hex"))] : [];
    const actual = await ledger.icrc1_balance_of({ owner: Principal.fromText(owner), subaccount: sub });
    if (actual.toString() !== expected) report.mismatches.push({ owner, subaccount, expected, actual: actual.toString() });
    if (++checked % 100 === 0) log(`[post] verified ${checked}/${entries.length}`);
  })));
  report.holders_checked = entries.length;
  report.checks.balances_match = report.mismatches.length === 0;

  // 2) supply matches
  const supply = await ledger.icrc1_total_supply();
  report.new_total_supply = supply.toString();
  report.checks.supply_matches = supply.toString() === expectedSupplyFromInputs();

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

  // 7) pause gate proof: a transfer while paused must Err with
  // TemporarilyUnavailable. Harmless negative probe — the pause gate rejects
  // before any balance logic runs, so this works with any signer.
  let pauseRejectsTransfer = false;
  {
    try {
      const selfPrin = id.getPrincipal();
      const tx = await ledger.icrc1_transfer({
        from_subaccount: [],
        to: { owner: selfPrin, subaccount: [] },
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

  // ---- MUTATING sections below: rehearsal only. On mainnet, unpausing is a
  // separate deliberate operator action, never a verifier side-effect. ----
  if (!REHEARSAL) {
    log(`[post] REHEARSAL not set — skipping unpause / transfer / icrc2 exercises (read-only mode)`);
  }
  if (REHEARSAL) {

  // Rehearsal-only: the "default" identity is a controller of the canister
  // (it created icrc1 in 09) so it can simulate the SNS / DAO calling
  // set_paused(false) as proposal #3.
  const controller = Actor.createActor(rustIdl, {
    agent: await localAgent(loadDfxIdentity("default")),
    canisterId,
  });
  const someHolder = entries.find((e) => !e.subaccount && BigInt(e.expected) > 1_000_000n);

  // 8) simulate SNS proposal #3: controller calls set_paused(false).
  const unpauseResult = await controller.set_paused(false);
  report.unpause_result = unpauseResult;
  report.checks.unpause_ok = "Ok" in unpauseResult && (await ledger.is_paused()) === false;

  // 9) post-unpause, a real transfer between two existing holders succeeds.
  // Pick a holder with enough balance, transfer 1000 units to a known principal.
  let transferAfterUnpauseOk = false;
  if (someHolder && report.checks.unpause_ok) {
    const srcPrin = someHolder.owner;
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

  // 9b) ICRC-2 smoke test: alice approves default to spend 5000, then we
  //     read the allowance back. Confirms the patched rust ledger's ICRC-2
  //     surface (icrc2_approve + icrc2_allowance) is wired through correctly
  //     post-migration. We don't run icrc2_transfer_from because alice needs
  //     to first approve herself enough headroom (icrc2_approve takes a fee
  //     out of alice's balance just like a transfer would).
  let icrc2Report = {};
  let icrc2ApproveOk = false;
  let icrc2AllowanceMatches = false;
  if (report.checks.unpause_ok) {
    try {
      const aliceIdentity = loadDfxIdentity("alice");
      const aliceActor = Actor.createActor(rustIdl, {
        agent: await localAgent(aliceIdentity),
        canisterId,
      });
      const aliceP = aliceIdentity.getPrincipal();
      const defaultP = id.getPrincipal();
      const approveAmount = 5_000n;
      const approveTx = await aliceActor.icrc2_approve({
        from_subaccount: [],
        spender: { owner: defaultP, subaccount: [] },
        amount: approveAmount,
        expected_allowance: [],
        expires_at: [],
        fee: [],
        memo: [],
        created_at_time: [],
      });
      icrc2Report.approve = approveTx;
      icrc2ApproveOk = "Ok" in approveTx;
      if (icrc2ApproveOk) {
        const allowance = await ledger.icrc2_allowance({
          account: { owner: aliceP, subaccount: [] },
          spender: { owner: defaultP, subaccount: [] },
        });
        icrc2Report.allowance = {
          allowance: allowance.allowance.toString(),
          expires_at: allowance.expires_at.length ? allowance.expires_at[0].toString() : null,
        };
        icrc2AllowanceMatches = allowance.allowance === approveAmount;
      }
    } catch (e) {
      icrc2Report.threw = String(e?.message || e);
    }
  }
  report.checks.icrc2_approve_ok = icrc2ApproveOk;
  report.checks.icrc2_allowance_matches = icrc2AllowanceMatches;
  report.icrc2 = icrc2Report;

  } // end REHEARSAL-only mutating sections

  // 10) block-index continuity (only if the bridge was wired in 02b).
  //
  // We perform three ICRC-3 reads and one icrc3_get_archives call:
  //   - icrc3_get_blocks([{start=0, length=5}]) → 5 historical rows, all via
  //     the bridge's archived_blocks callback; phash = null on each.
  //   - icrc3_get_blocks([{start=N-2, length=8}]) — the headline three-tier
  //     walk. Expect ≤ 3 archived_blocks entries (bridge + rust-spawned),
  //     plus tail blocks from the rust ledger's local log. Walk each callback
  //     and assemble a contiguous range of 8 indices.
  //   - icrc3_get_archives({from = null}) → list of pre-seeded + dynamically
  //     spawned archives. We expect AT LEAST one entry (the bridge); the
  //     rust-spawned archive may or may not have spawned (depends on
  //     post-import block count vs. trigger_threshold). If it did spawn, we
  //     expect exactly two; if not, exactly one.
  const deploy = existsSync("out/orchestrator_deploy.json")
    ? JSON.parse(readFileSync("out/orchestrator_deploy.json", "utf8"))
    : {};
  const bridgeId = deploy?.bridge?.bridge_canister_id || null;
  if (bridgeId) {
    log(`[icrc3] bridge wired in deploy (id=${bridgeId}); running three-tier walk`);
    const icrc3Report = { bridge_canister_id: bridgeId };
    try {
      // -------- check A: earliest EXISTING blocks come via the bridge.
      // Mainnet truth: global ids [0, position_offset) are a pre-existing
      // hole (lost years ago) — the bridge must serve them as EMPTY, and
      // the first real blocks start at position_offset.
      const { N, positionOffset } = await readBridgeLayout(await localAgent(id));
      icrc3Report.derived_N = N.toString();
      icrc3Report.position_offset = positionOffset.toString();

      if (positionOffset > 0n) {
        const holeLen = positionOffset < 5n ? positionOffset : 5n;
        const respHole = await ledger.icrc3_get_blocks([{ start: 0n, length: holeLen }]);
        const holeBlocks = await walkAndCollect(IDL, await localAgent(id), [{ start: 0n, length: holeLen }], respHole);
        icrc3Report.hole_probe = { asked: holeLen.toString(), collected: holeBlocks.length };
        report.checks.icrc3_hole_empty = holeBlocks.length === 0;
      }

      const firstReal = positionOffset;
      const respFirst = await ledger.icrc3_get_blocks([
        { start: firstReal, length: 5n },
      ]);
      icrc3Report.first5_start = firstReal.toString();
      icrc3Report.first5_log_length = respFirst.log_length.toString();
      icrc3Report.first5_inline_blocks = respFirst.blocks.length;
      icrc3Report.first5_archived_blocks = respFirst.archived_blocks.length;

      // Walk the callbacks to assemble the actual 5 earliest-real blocks.
      const first5 = await walkAndCollect(IDL, await localAgent(id), [{ start: firstReal, length: 5n }], respFirst);
      icrc3Report.first5_blocks_collected = first5.length;
      icrc3Report.first5_ids = first5.map((b) => b.id.toString());
      // Each historical block must omit `phash` (no chain crypto across the bridge).
      icrc3Report.first5_phash_null = first5.every((b) => !hasField(b.block, "phash"));
      // Each historical block's btype must be one of the bridge's lowercase markers.
      icrc3Report.first5_btypes = first5.map((b) => mapField(b.block, "btype"));
      const validBtypes = ["1mint", "1burn", "1xfer"];
      icrc3Report.first5_btypes_valid = icrc3Report.first5_btypes.every((bt) =>
        validBtypes.includes(bt),
      );

      report.checks.icrc3_first5_via_bridge = icrc3Report.first5_archived_blocks > 0;
      report.checks.icrc3_first5_phash_null = icrc3Report.first5_phash_null;
      report.checks.icrc3_first5_btypes_valid = icrc3Report.first5_btypes_valid;

      // -------- check B: list archives; must include the bridge
      const archives = await ledger.icrc3_get_archives({ from: [] });
      icrc3Report.archives = archives.map((a) => ({
        canister_id: a.canister_id.toText(),
        start: a.start.toString(),
        end: a.end.toString(),
      }));
      const bridgeInList = archives.find(
        (a) => a.canister_id.toText() === bridgeId,
      );
      report.checks.icrc3_archives_lists_bridge = !!bridgeInList;
      if (bridgeInList) {
        // The bridge's range must start at 0. Its end equals N-1.
        report.checks.icrc3_bridge_starts_at_0 = bridgeInList.start === 0n;
        icrc3Report.bridge_end = bridgeInList.end.toString();
      }

      // Positively assert that the rust ledger spawned its own archive node
      // before we claim "three tier" success. Without this, a walk that
      // touches only [pre-N, local] (no auto-spawn happened) would silently
      // pass the contiguous + straddles checks while only exercising TWO
      // tiers (bridge + local). The synthetic-history profile sets
      // trigger_threshold=50 + does a post-unpause transfer to force a
      // spawn; if that doesn't happen (cycles or trigger config), this
      // check fails and surfaces the gap.
      const rustSpawnedArchive = archives.find(
        (a) => a.canister_id.toText() !== bridgeId && a.start > 0n,
      );
      report.checks.icrc3_three_tiers_present = !!rustSpawnedArchive;
      if (rustSpawnedArchive) {
        icrc3Report.rust_archive = {
          canister_id: rustSpawnedArchive.canister_id.toText(),
          start: rustSpawnedArchive.start.toString(),
          end: rustSpawnedArchive.end.toString(),
        };
      }

      // -------- check C: three-tier walk straddling [N-2, N+...)
      // pick a window that spans bridge tier (pre-N), rust-spawned archive
      // tier (just past N), AND local tier (above N + spawned range).
      const NB = N;
      if (NB > 2n) {
        const start = NB - 2n;
        // If the rust archive spawned, walk across its END so we land in
        // local for at least one block. Otherwise default to 8 (covers
        // bridge + local but not three tiers — and check above will catch
        // the gap).
        const walkLen = rustSpawnedArchive
          ? rustSpawnedArchive.end - start + 2n
          : 8n;
        const args = [{ start, length: walkLen }];
        const respWalk = await ledger.icrc3_get_blocks(args);
        icrc3Report.walk_window = { start: start.toString(), length: walkLen.toString() };
        icrc3Report.walk_inline_blocks = respWalk.blocks.length;
        icrc3Report.walk_archived_callbacks = respWalk.archived_blocks.length;
        const walked = await walkAndCollect(IDL, await localAgent(id), args, respWalk);
        icrc3Report.walk_collected = walked.length;
        icrc3Report.walk_ids = walked.map((b) => b.id.toString());
        // Ids must form the contiguous run [start..start+walkLen).
        const idsBigInt = walked.map((b) => BigInt(b.id));
        const contiguous = idsBigInt.length > 0 && idsBigInt.every(
          (id, i) => id === start + BigInt(i),
        );
        report.checks.icrc3_three_tier_contiguous = contiguous;
        // We must have seen at least one historical (pre-N) row AND at
        // least one post-N row in this single walk. When the rust archive
        // is present we additionally require the walk to touch the local
        // tier (an inline block, not via an archived_blocks callback).
        const sawPreN = idsBigInt.some((id) => id < NB);
        const sawPostN = idsBigInt.some((id) => id >= NB);
        report.checks.icrc3_three_tier_straddles = sawPreN && sawPostN;
        if (rustSpawnedArchive) {
          const rustEnd = rustSpawnedArchive.end;
          const sawLocal = idsBigInt.some((id) => id > rustEnd);
          report.checks.icrc3_walk_touches_local = sawLocal;
        }
      } else {
        log(`[icrc3] N=${NB} too small for three-tier walk; skipping`);
        report.checks.icrc3_three_tier_contiguous = true;
        report.checks.icrc3_three_tier_straddles = true;
      }
    } catch (e) {
      log(`[icrc3] walk threw partway through: ${e?.stack || e}`);
      icrc3Report.error = String(e?.message || e);
      // Only mark unset checks as false; leave earlier successes intact so
      // operators can see which step actually broke.
      const keys = [
        "icrc3_first5_via_bridge",
        "icrc3_first5_phash_null",
        "icrc3_first5_btypes_valid",
        "icrc3_archives_lists_bridge",
        "icrc3_three_tiers_present",
        "icrc3_three_tier_contiguous",
        "icrc3_three_tier_straddles",
      ];
      for (const k of keys) {
        if (typeof report.checks[k] === "undefined") report.checks[k] = false;
      }
    }
    report.icrc3 = icrc3Report;
  } else {
    log(`[icrc3] no bridge wired in deploy — skipping continuity checks`);
  }

  const pass = Object.values(report.checks).every(Boolean);
  report.pass = pass;
  writeFileSync(
    "out/post_migration_report.json",
    JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2),
  );
  log(`-> out/post_migration_report.json`);
  const show = (k) => report.checks[k] ?? "skipped";
  console.log(`[post-migration] ${pass ? "PASS" : "FAIL"} ` +
    `balances=${show("balances_match")} supply=${show("supply_matches")} ` +
    `logo=${show("logo_present")} icrc3=${show("icrc3_present")} ` +
    `paused=${show("is_paused_true")} locked=${show("migration_locked")} ` +
    `import_locked=${show("import_locked")} pause_rejects=${show("paused_rejects_transfer")} ` +
    `unpause=${show("unpause_ok")} xfer_ok=${show("transfer_after_unpause")} ` +
    `holders=${report.holders_checked} mismatches=${report.mismatches.length}`);
  process.exit(pass ? 0 : 1);
}

// ICRC-3 helpers. ICRC3Value is a Variant; candid decoders give us tagged
// objects like { Map: [...] } / { Text: "1mint" } / { Nat: 5n } / { Blob: ... }.

function hasField(blockMap, field) {
  if (!("Map" in blockMap)) return false;
  return blockMap.Map.some(([k]) => k === field);
}
function getField(blockMap, field) {
  if (!("Map" in blockMap)) return undefined;
  const entry = blockMap.Map.find(([k]) => k === field);
  return entry ? entry[1] : undefined;
}
function mapField(blockMap, field) {
  const v = getField(blockMap, field);
  if (!v) return undefined;
  if ("Text" in v) return v.Text;
  if ("Nat" in v) return v.Nat.toString();
  if ("Int" in v) return v.Int.toString();
  if ("Blob" in v) return Buffer.from(v.Blob).toString("hex");
  return null;
}

/// Walk a GetBlocksResult through all `archived_blocks` callbacks (one level;
/// the bridge declares itself terminal). Returns the union of inline `blocks`
/// + every recursive `blocks` from each callback. Ordering is by callback
/// dispatch order then ICRC-3 BlockWithId id, but we sort by id at the end
/// for deterministic comparison.
///
/// @dfinity/agent decodes a Func reference as `[Principal, methodName]`, not
/// as a JS function, so we manually re-bind each callback to an actor and
/// invoke it.
async function walkAndCollect(IDL, agent, origArgs, resp) {
  const collected = [...resp.blocks];
  for (const arch of resp.archived_blocks) {
    const [calleePrincipal, methodName] = arch.callback;
    // Build a one-method service IDL matching the callback signature. Use
    // `query` to match the rust archive's signature; the bridge (composite)
    // is reachable through the same ingress path.
    const cbTypes = icrc3Types(IDL);
    const cbIdl = ({ IDL: I }) =>
      I.Service({
        [methodName]: I.Func(
          [I.Vec(cbTypes.GetBlocksArg)],
          [cbTypes.GetBlocksResult],
          ["query"],
        ),
      });
    const cbActor = Actor.createActor(cbIdl, {
      agent,
      canisterId: calleePrincipal,
    });
    const sub = await cbActor[methodName](arch.args);
    // Recurse one more level: the rust spawned archive can in principle have
    // further archived_blocks, though in our setup neither does. Keep it
    // shallow (single level) to avoid runaway in case of an archive chain.
    for (const b of sub.blocks) collected.push(b);
  }
  collected.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return collected;
}

/// Derive N (the bridge chain cutoff) + the position offset (start of the
/// pre-existing hole) from the bridge's get_layout(). Pulls the bridge id
/// from out/orchestrator_deploy.json. THROWS on any failure — the caller
/// relies on N for window centering, and silently substituting `log_length`
/// (which includes post-N blocks) would mis-target the three-tier walk
/// while reporting success.
async function readBridgeLayout(agent) {
  const summaryPath = "out/orchestrator_deploy.json";
  if (!existsSync(summaryPath)) {
    throw new Error(
      `readBridgeLayout: ${summaryPath} not found — orchestrator was not deployed via 02b in this run`,
    );
  }
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  if (!summary?.bridge?.bridge_canister_id) {
    throw new Error(
      `readBridgeLayout: ${summaryPath} has no bridge.bridge_canister_id — WITH_BRIDGE was not set in 02b`,
    );
  }
  const bridgeIdl = ({ IDL }) =>
    IDL.Service({
      get_layout: IDL.Func(
        [],
        [
          IDL.Record({
            legacy_archive_id: IDL.Principal,
            archived_end: IDL.Nat,
            position_offset: IDL.Nat,
            legacy_count: IDL.Nat,
            pulled: IDL.Nat,
            pull_complete: IDL.Bool,
            unarchived_count: IDL.Nat,
            last_index: IDL.Nat,
          }),
        ],
        ["query"],
      ),
    });
  const bridgeActor = Actor.createActor(bridgeIdl, {
    agent,
    canisterId: Principal.fromText(summary.bridge.bridge_canister_id),
  });
  const layout = await bridgeActor.get_layout();
  if (!layout.pull_complete) {
    throw new Error(`readBridgeLayout: bridge pull_complete=false (pulled=${layout.pulled}/${layout.legacy_count})`);
  }
  return {
    N: BigInt(layout.last_index) + 1n, // N = last_index + 1
    positionOffset: BigInt(layout.position_offset),
  };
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
