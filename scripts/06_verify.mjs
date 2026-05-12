#!/usr/bin/env node
// Verify migration integrity for Paths A and (when available) C.
// Reads out/snapshot.ndjson + out/accounts.json + old ledger balances,
// then queries the new ledger(s) and reports per-principal mismatches.
//
// Outputs out/verify_report.json and a human-readable summary on stdout.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log, loadJson } from "./lib/io.mjs";
import { writeFileSync, existsSync } from "node:fs";

const balanceIdl = ({ IDL }) => {
  const Subaccount = IDL.Vec(IDL.Nat8);
  const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Subaccount) });
  return IDL.Service({
    icrc1_balance_of: IDL.Func([Account], [IDL.Nat], ["query"]),
    icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
  });
};

async function main() {
  const identity = loadDfxIdentity("minter");
  const agent = await localAgent(identity);

  const oldId = dfxCanisterId("icrc1", "local");
  const oldLedger = Actor.createActor(balanceIdl, { agent, canisterId: oldId });

  const accounts = loadJson("out/accounts.json");

  // 1) Authoritative balances = old ledger's icrc1_balance_of for each known account.
  log(`reading authoritative balances from old ledger for ${accounts.length} accounts`);
  const expected = [];
  for (const a of accounts) {
    const p = Principal.fromText(a.principal);
    const bal = await oldLedger.icrc1_balance_of({ owner: p, subaccount: [] });
    if (bal > 0n) expected.push({ principal: a.principal, balance: bal });
  }
  const expectedTotal = expected.reduce((s, x) => s + x.balance, 0n);
  const oldSupply = await oldLedger.icrc1_total_supply();
  log(`expected total = ${expectedTotal}, old ledger supply = ${oldSupply}`);

  const report = {
    expected_total: expectedTotal.toString(),
    old_ledger_total_supply: oldSupply.toString(),
    holders: expected.length,
    paths: {},
  };

  await verifyPath("official", "icrc3-official", agent, expected, oldSupply, report);
  if (canResolveCanister("icrc3-patched")) {
    await verifyPath("patched", "icrc3-patched", agent, expected, oldSupply, report);
  } else {
    report.paths.patched = { skipped: true, reason: "icrc3-patched canister not deployed" };
  }

  writeFileSync("out/verify_report.json", JSON.stringify(report, null, 2));
  log(`-> out/verify_report.json`);

  // Pretty print summary
  for (const [name, data] of Object.entries(report.paths)) {
    if (data.skipped) {
      console.log(`[${name}] SKIPPED: ${data.reason}`);
      continue;
    }
    const status = data.balance_match && data.supply_match ? "PASS" : "FAIL";
    console.log(`[${name}] ${status} balance_match=${data.balance_match} supply_match=${data.supply_match} mismatches=${data.mismatches.length}`);
  }

  const anyFail = Object.values(report.paths).some(
    (p) => !p.skipped && (!p.balance_match || !p.supply_match),
  );
  process.exit(anyFail ? 1 : 0);
}

function canResolveCanister(name) {
  try {
    dfxCanisterId(name, "local");
    return true;
  } catch {
    return false;
  }
}

async function verifyPath(label, canisterName, agent, expected, oldSupply, report) {
  const newId = dfxCanisterId(canisterName, "local");
  const ledger = Actor.createActor(balanceIdl, { agent, canisterId: newId });

  const mismatches = [];
  let total = 0n;
  for (const e of expected) {
    const p = Principal.fromText(e.principal);
    const actual = await ledger.icrc1_balance_of({ owner: p, subaccount: [] });
    total += actual;
    if (actual !== e.balance) {
      mismatches.push({
        principal: e.principal,
        expected: e.balance.toString(),
        actual: actual.toString(),
        diff: (actual - e.balance).toString(),
      });
    }
  }
  const newSupply = await ledger.icrc1_total_supply();

  report.paths[label] = {
    canister_id: newId.toText(),
    balance_match: mismatches.length === 0,
    supply_match: newSupply === oldSupply,
    new_total_supply: newSupply.toString(),
    summed_balances: total.toString(),
    mismatches,
  };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
