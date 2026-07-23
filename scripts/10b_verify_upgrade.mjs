#!/usr/bin/env node
// Rehearsal step C gate: verify the in-place upgrade preserved EVERY holder's
// balance + total supply + logo, and that the new migration endpoints are live.
// Reads out/pre_upgrade_state.json. Writes out/upgrade_report.json.
// Exit non-zero (and write state_preserved=false) on any mismatch — the
// rehearsal must STOP here if the classic->classic upgrade didn't preserve state.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { idlFactory } from "./lib/idl_clown.mjs";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log, loadJson } from "./lib/io.mjs";
import { createPool } from "./lib/pool.mjs";
import { readFileSync, writeFileSync } from "node:fs";

// New endpoints added by the upgrade (subset, for verification).
const newIdl = ({ IDL }) => {
  const Sub = IDL.Vec(IDL.Nat8);
  const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Sub) });
  const Value = IDL.Variant({ Nat: IDL.Nat, Int: IDL.Int, Text: IDL.Text, Blob: IDL.Vec(IDL.Nat8) });
  // Smarter list_balances page: self-describing pagination with explicit total
  // + next_offset. Server clamps to MAX_PAGE_ROWS = 5000 regardless of `limit`.
  const ListBalancesPage = IDL.Record({
    entries: IDL.Vec(IDL.Tuple(Account, IDL.Nat)),
    total: IDL.Nat,
    next_offset: IDL.Opt(IDL.Nat),
  });
  const FlushResult = IDL.Variant({ ok: IDL.Nat, err: IDL.Text });
  return IDL.Service({
    icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
    icrc1_balance_of: IDL.Func([Account], [IDL.Nat], ["query"]),
    icrc1_metadata: IDL.Func([], [IDL.Vec(IDL.Tuple(IDL.Text, Value))], ["query"]),
    is_readonly: IDL.Func([], [IDL.Bool], ["query"]),
    set_readonly: IDL.Func([IDL.Bool], [IDL.Variant({ ok: IDL.Null, err: IDL.Text })], []),
    get_migration_controller: IDL.Func([], [IDL.Opt(IDL.Principal)], ["query"]),
    get_pause_authorized: IDL.Func(
      [],
      [IDL.Record({ hardcoded: IDL.Vec(IDL.Principal), migration_controller: IDL.Opt(IDL.Principal) })],
      ["query"],
    ),
    list_balances: IDL.Func([IDL.Nat, IDL.Nat], [ListBalancesPage], ["query"]),
    count_balances: IDL.Func([], [IDL.Nat], ["query"]),
    get_total_tx: IDL.Func([], [IDL.Nat], ["query"]),
    get_archive_stored_txs: IDL.Func([], [IDL.Nat], ["query"]),
    flush_archive: IDL.Func([], [FlushResult], []),
  });
};

async function main() {
  const callResult = readFileSync("out/upgrade_call_result.txt", "utf8").trim();
  const pre = loadJson("out/pre_upgrade_state.json");
  const id = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1");
  const orchId = dfxCanisterId("migration_orchestrator");
  const ledger = Actor.createActor(newIdl, { agent: await localAgent(id), canisterId });

  const report = { upgrade_call: callResult, checks: {}, mismatches: [], state_preserved: false };

  if (callResult !== "ok") {
    report.checks.upgrade_call = false;
    writeFileSync("out/upgrade_report.json", JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    log(`[upgrade] FAIL: upgrade call itself failed (classic->classic rejected). HARD GATE.`);
    process.exit(1);
  }

  // 1) Total supply preserved.
  const newSupply = await ledger.icrc1_total_supply();
  report.checks.supply_preserved = newSupply.toString() === pre.total_supply;
  report.new_total_supply = newSupply.toString();
  report.pre_total_supply = pre.total_supply;

  // 2) Every holder's balance preserved.
  const pool = createPool(100);
  const entries = Object.entries(pre.balances);
  let checked = 0;
  await Promise.all(entries.map(([principal, expected]) => pool.run(async () => {
    const actual = await ledger.icrc1_balance_of({ owner: Principal.fromText(principal), subaccount: [] });
    if (actual.toString() !== expected) {
      report.mismatches.push({ principal, expected, actual: actual.toString() });
    }
    if (++checked % 100 === 0) log(`[upgrade] verified ${checked}/${entries.length}`);
  })));
  report.checks.balances_preserved = report.mismatches.length === 0;
  report.holders_checked = entries.length;

  // 3) Logo preserved.
  const metadata = await ledger.icrc1_metadata();
  report.checks.logo_preserved = metadata.some(([k]) => k === "icrc1:logo");

  // 4) New endpoints live + wired.
  report.checks.is_readonly_false = (await ledger.is_readonly()) === false;
  const mc = await ledger.get_migration_controller();
  report.checks.migration_controller_set = mc.length > 0 && mc[0].toText() === orchId.toText();
  // Hardcoded pause-authorized set visible (f13afe8+: replaces the removed
  // migration_exporters list; list_balances / count_balances are PUBLIC now).
  const pauseAuth = await ledger.get_pause_authorized();
  report.checks.pause_authorized_set = pauseAuth.hardcoded.length > 0;
  report.pause_authorized = pauseAuth.hardcoded.map((p) => p.toText());
  // list_balances is public — any caller gets real rows.
  const lb = await ledger.list_balances(0n, 5n);
  report.checks.list_balances_responds = Array.isArray(lb.entries) && typeof lb.total === "bigint";

  // 5) flush_archive gate (added for the mainnet flush-before-snapshot step).
  // The upgrade is driven by the `default` identity — a controller, hence in
  // the pause-authorized set. Sequence proves:
  //   a) flush refuses while the ledger is live (readonly gate),
  //   b) after set_readonly(true), flush drains the buffer into the EXISTING
  //      archive so get_archive_stored_txs == get_total_tx,
  //   c) flush is idempotent (second call is an ok no-op).
  // The ledger is left FROZEN — mainnet-faithful order (freeze → flush →
  // export → migrate); the orchestrator's own set_readonly(true) is idempotent.
  //
  // Precondition for (b): an archive must EXIST (mainnet: tgok4 with 234k
  // txs). The seed stays under the 2000-tx auto-archive threshold because the
  // ORIGINAL wasm's creation constant (200 B cycles) predates the 500 B
  // canister-creation fee and always fails on modern replicas. So we cross
  // the threshold HERE, post-upgrade, under the endpoints wasm (whose
  // creation constant is bumped to 1 T — dead code on mainnet): transfer
  // until total_tx >= 2005, which fires the auto-archive at 2000 and leaves
  // a small live buffer for the flush to drain.
  const txIdl = ({ IDL }) => {
    const Sub = IDL.Vec(IDL.Nat8);
    const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Sub) });
    return IDL.Service({
      icrc1_transfer: IDL.Func(
        [IDL.Record({
          from_subaccount: IDL.Opt(Sub), to: Account, amount: IDL.Nat,
          fee: IDL.Opt(IDL.Nat), memo: IDL.Opt(IDL.Vec(IDL.Nat8)), created_at_time: IDL.Opt(IDL.Nat64),
        })],
        [IDL.Variant({ Ok: IDL.Nat, Err: IDL.Reserved })],
        [],
      ),
    });
  };
  const minterTx = Actor.createActor(txIdl, { agent: await localAgent(id), canisterId });
  const alicePrin = loadDfxIdentity("alice").getPrincipal();
  let totalNow = await ledger.get_total_tx();
  const CROSS_TARGET = 2005n;
  if (totalNow < CROSS_TARGET) {
    log(`[upgrade] crossing the auto-archive threshold: total_tx=${totalNow} -> ${CROSS_TARGET}`);
    while (totalNow < CROSS_TARGET) {
      const r = await minterTx.icrc1_transfer({
        from_subaccount: [], to: { owner: alicePrin, subaccount: [] },
        amount: 100_000n, fee: [], memo: [], created_at_time: [],
      });
      if (!("Ok" in r)) throw new Error(`threshold-crossing transfer failed: ${JSON.stringify(r)}`);
      totalNow = await ledger.get_total_tx();
    }
  }
  const storedPreFlush = await ledger.get_archive_stored_txs();
  report.archive_stored_pre_flush = storedPreFlush.toString();
  report.checks.auto_archive_fired = storedPreFlush > 0n && storedPreFlush < totalNow;

  const controllerLedger = Actor.createActor(newIdl, {
    agent: await localAgent(loadDfxIdentity("default")),
    canisterId,
  });
  const flushLive = await controllerLedger.flush_archive();
  report.checks.flush_refused_while_live = "err" in flushLive;
  report.flush_while_live = flushLive;
  const ro = await controllerLedger.set_readonly(true);
  report.checks.set_readonly_ok = "ok" in ro;
  const preTotal = await ledger.get_total_tx();
  const flush1 = await controllerLedger.flush_archive();
  report.flush_result = flush1;
  const storedAfter = await ledger.get_archive_stored_txs();
  const totalAfter = await ledger.get_total_tx();
  report.archive_stored_after_flush = storedAfter.toString();
  report.total_tx_after_flush = totalAfter.toString();
  report.checks.flush_ok =
    "ok" in flush1 && storedAfter === totalAfter && totalAfter === preTotal;
  const flush2 = await controllerLedger.flush_archive();
  report.checks.flush_idempotent = "ok" in flush2 && flush2.ok === flush1.ok;

  report.state_preserved =
    report.checks.supply_preserved &&
    report.checks.balances_preserved &&
    report.checks.logo_preserved &&
    report.checks.is_readonly_false &&
    report.checks.migration_controller_set &&
    report.checks.pause_authorized_set &&
    report.checks.auto_archive_fired &&
    report.checks.flush_refused_while_live &&
    report.checks.set_readonly_ok &&
    report.checks.flush_ok &&
    report.checks.flush_idempotent;

  writeFileSync("out/upgrade_report.json", JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  log(`-> out/upgrade_report.json`);
  console.log(`[upgrade] ${report.state_preserved ? "PASS" : "FAIL"} ` +
    `supply=${report.checks.supply_preserved} balances=${report.checks.balances_preserved} ` +
    `logo=${report.checks.logo_preserved} readonly=${report.checks.is_readonly_false} ` +
    `controller=${report.checks.migration_controller_set} pause_auth=${report.checks.pause_authorized_set} ` +
    `flush_refused_live=${report.checks.flush_refused_while_live} flush_ok=${report.checks.flush_ok} ` +
    `flush_idem=${report.checks.flush_idempotent} mismatches=${report.mismatches.length}`);
  process.exit(report.state_preserved ? 0 : 1);
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
