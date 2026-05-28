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
  return IDL.Service({
    icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
    icrc1_balance_of: IDL.Func([Account], [IDL.Nat], ["query"]),
    icrc1_symbol: IDL.Func([], [IDL.Text], ["query"]),
    icrc1_metadata: IDL.Func([], [IDL.Vec(IDL.Tuple(IDL.Text, Value))], ["query"]),
    icrc3_supported_block_types: IDL.Func([], [IDL.Vec(IDL.Record({ block_type: IDL.Text, url: IDL.Text }))], ["query"]),
  });
};

async function main() {
  const pre = loadJson("out/pre_upgrade_state.json");
  const id = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1", "local");
  const ledger = Actor.createActor(rustIdl, { agent: await localAgent(id), canisterId });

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

  const pass = Object.values(report.checks).every(Boolean);
  report.pass = pass;
  writeFileSync("out/post_migration_report.json", JSON.stringify(report, null, 2));
  log(`-> out/post_migration_report.json`);
  console.log(`[post-migration] ${pass ? "PASS" : "FAIL"} ` +
    `balances=${report.checks.balances_match} supply=${report.checks.supply_matches} ` +
    `logo=${report.checks.logo_present} icrc3=${report.checks.icrc3_present} ` +
    `holders=${report.holders_checked} mismatches=${report.mismatches.length}`);
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
