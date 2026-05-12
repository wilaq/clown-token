#!/usr/bin/env node
// Verify the migrated ledger matches the snapshot.
//
// Inputs:
//   out/balance_snapshot.ndjson — authoritative source
//   icrc3-official              — local canister installed by scripts/05_migrate.mjs
//
// For each snapshot entry, query icrc1_balance_of on the new ledger and assert
// it equals the snapshot's recorded balance. Also assert
// icrc1_total_supply(icrc3-official) == sum(snapshot balances).
//
// Output: out/verify_report.json. Exit non-zero on any mismatch.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import {
  localAgent,
  loadDfxIdentity,
  dfxCanisterId,
} from "./lib/agent.mjs";
import { log, readNdjson } from "./lib/io.mjs";
import { createPool } from "./lib/pool.mjs";
import { writeFileSync } from "node:fs";

const IN_FLIGHT = parseInt(process.env.IN_FLIGHT || "100", 10);
const PROGRESS_EVERY = parseInt(process.env.PROGRESS_EVERY || "500", 10);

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
  const newId = dfxCanisterId("icrc3-official", "local");
  const ledger = Actor.createActor(balanceIdl, { agent, canisterId: newId });

  const snapshot = readNdjson("out/balance_snapshot.ndjson");
  if (snapshot.length === 0) {
    log(`ERROR: out/balance_snapshot.ndjson is empty.`);
    process.exit(1);
  }
  log(`verifying ${snapshot.length} balances against icrc3-official (${newId.toText()})`);

  const pool = createPool(IN_FLIGHT);
  const mismatches = [];
  let done = 0;
  const start = Date.now();
  let summedActual = 0n;

  await Promise.all(
    snapshot.map((row) =>
      pool.run(async () => {
        const account = {
          owner: Principal.fromText(row.owner),
          subaccount: hexToSubaccount(row.subaccount),
        };
        const expected = BigInt(row.balance);
        const actual = await ledger.icrc1_balance_of(account);
        summedActual += actual;
        if (actual !== expected) {
          mismatches.push({
            owner: row.owner,
            subaccount: row.subaccount,
            expected: expected.toString(),
            actual: actual.toString(),
            diff: (actual - expected).toString(),
          });
        }
        done++;
        if (done % PROGRESS_EVERY === 0) {
          const rate = (done / ((Date.now() - start) / 1000)).toFixed(1);
          log(`verify progress ${done}/${snapshot.length} mismatches=${mismatches.length} rate=${rate}/s`);
        }
      })
    )
  );

  const newSupply = await ledger.icrc1_total_supply();
  const expectedTotal = snapshot.reduce((s, r) => s + BigInt(r.balance), 0n);
  const balanceMatch = mismatches.length === 0;
  const supplyMatch = newSupply === expectedTotal;

  const report = {
    canister_id: newId.toText(),
    holders_checked: snapshot.length,
    balance_match: balanceMatch,
    supply_match: supplyMatch,
    expected_total: expectedTotal.toString(),
    new_total_supply: newSupply.toString(),
    summed_actual_from_balance_of: summedActual.toString(),
    mismatches,
  };
  writeFileSync("out/verify_report.json", JSON.stringify(report, null, 2));
  log(`-> out/verify_report.json`);

  const status = balanceMatch && supplyMatch ? "PASS" : "FAIL";
  console.log(`[official] ${status} balance_match=${balanceMatch} supply_match=${supplyMatch} mismatches=${mismatches.length}`);
  process.exit(balanceMatch && supplyMatch ? 0 : 1);
}

function hexToSubaccount(hex) {
  if (!hex) return [];
  const bytes = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  return [bytes];
}

main().catch((e) => {
  log(`FATAL: ${e?.stack || e}`);
  process.exit(1);
});
