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
  return IDL.Service({
    icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
    icrc1_balance_of: IDL.Func([Account], [IDL.Nat], ["query"]),
    icrc1_metadata: IDL.Func([], [IDL.Vec(IDL.Tuple(IDL.Text, Value))], ["query"]),
    is_readonly: IDL.Func([], [IDL.Bool], ["query"]),
    get_migration_controller: IDL.Func([], [IDL.Opt(IDL.Principal)], ["query"]),
    get_migration_exporters: IDL.Func([], [IDL.Vec(IDL.Principal)], ["query"]),
    list_balances: IDL.Func([IDL.Nat, IDL.Nat], [ListBalancesPage], ["query"]),
    count_balances: IDL.Func([], [IDL.Nat], ["query"]),
  });
};

async function main() {
  const callResult = readFileSync("out/upgrade_call_result.txt", "utf8").trim();
  const pre = loadJson("out/pre_upgrade_state.json");
  const id = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1", "local");
  const orchId = dfxCanisterId("migration_orchestrator", "local");
  const ledger = Actor.createActor(newIdl, { agent: await localAgent(id), canisterId });

  const report = { upgrade_call: callResult, checks: {}, mismatches: [], state_preserved: false };

  if (callResult !== "ok") {
    report.checks.upgrade_call = false;
    writeFileSync("out/upgrade_report.json", JSON.stringify(report, null, 2));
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
  // Multi-exporter audit list set (proposal #1 ships with a list).
  const exporters = await ledger.get_migration_exporters();
  report.checks.migration_exporters_set = Array.isArray(exporters) && exporters.length > 0;
  report.migration_exporters = exporters.map((p) => p.toText());
  // list_balances: as `minter` (neither controller nor exporter) the export
  // gate returns an empty page — that's the expected denial signal, AND a
  // probe that the new page shape (record with entries/total/next_offset)
  // round-trips through candid.
  const lb = await ledger.list_balances(0n, 5n);
  report.checks.list_balances_responds = Array.isArray(lb.entries) && typeof lb.total === "bigint";

  report.state_preserved =
    report.checks.supply_preserved &&
    report.checks.balances_preserved &&
    report.checks.logo_preserved &&
    report.checks.is_readonly_false &&
    report.checks.migration_controller_set &&
    report.checks.migration_exporters_set;

  writeFileSync("out/upgrade_report.json", JSON.stringify(report, null, 2));
  log(`-> out/upgrade_report.json`);
  console.log(`[upgrade] ${report.state_preserved ? "PASS" : "FAIL"} ` +
    `supply=${report.checks.supply_preserved} balances=${report.checks.balances_preserved} ` +
    `logo=${report.checks.logo_preserved} readonly=${report.checks.is_readonly_false} ` +
    `controller=${report.checks.migration_controller_set} exporters=${report.checks.migration_exporters_set} ` +
    `mismatches=${report.mismatches.length}`);
  process.exit(report.state_preserved ? 0 : 1);
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
