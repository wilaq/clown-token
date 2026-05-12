#!/usr/bin/env node
// Snapshot the balance of every principal we know about.
//
// Source of principals:
//   1. out/accounts.json (written by scripts/03_generate_txs.mjs)
//   2. The source ledger's icrc1_minting_account() (always added, dedup'd)
//
// For each (owner, subaccount) tuple, queries `icrc1_balance_of` and writes
// non-zero balances to out/balance_snapshot.ndjson. Sanity-checks the sum
// against icrc1_total_supply() and records the result in out/04_summary.json.
//
// This script DELIBERATELY does NOT walk tx history or archives. For the local
// test, accounts.json is sufficient. For real CLOWN migration the team would
// either (a) walk tx history once or (b) patch the source ledger to expose a
// list-accounts query — both out of scope here. See README_MIGRATION.md.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { idlFactory } from "./lib/idl_clown.mjs";
import {
  localAgent,
  loadDfxIdentity,
  dfxCanisterId,
  accountKey,
} from "./lib/agent.mjs";
import { log, loadJson } from "./lib/io.mjs";
import { createPool } from "./lib/pool.mjs";
import { writeFile } from "node:fs/promises";

const IN_FLIGHT = parseInt(process.env.IN_FLIGHT || "100", 10);
const PROGRESS_EVERY = parseInt(process.env.PROGRESS_EVERY || "500", 10);

async function main() {
  const identity = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1", "local");
  const agent = await localAgent(identity);
  const ledger = Actor.createActor(idlFactory, { agent, canisterId });

  log(`source canister: ${canisterId.toText()}`);

  // 1) Build the discovery set.
  const accounts = loadJson("out/accounts.json");
  log(`accounts.json has ${accounts.length} principals`);

  const discovered = new Map(); // accountKey -> {owner, subaccount}
  for (const a of accounts) {
    const acct = { owner: Principal.fromText(a.principal), subaccount: [] };
    discovered.set(accountKey(acct), acct);
  }

  const mintingAccountOpt = await ledger.icrc1_minting_account();
  let mintingAccount = null;
  if (mintingAccountOpt.length > 0) {
    const m = mintingAccountOpt[0];
    mintingAccount = { owner: m.owner, subaccount: m.subaccount };
    discovered.set(accountKey({ owner: m.owner, subaccount: m.subaccount }), {
      owner: m.owner,
      subaccount: m.subaccount,
    });
    log(`minting account: ${m.owner.toText()}${m.subaccount.length ? " (with subaccount)" : ""}`);
  } else {
    log(`source ledger reports no minting account`);
  }

  log(`discovery set size: ${discovered.size} unique accounts`);

  // 2) Query balance_of for each, in parallel.
  const sourceSupply = await ledger.icrc1_total_supply();
  log(`source icrc1_total_supply = ${sourceSupply}`);

  const pool = createPool(IN_FLIGHT);
  const entries = [...discovered.values()];
  const results = new Array(entries.length);
  let done = 0;
  const start = Date.now();

  await Promise.all(
    entries.map((acct, idx) =>
      pool.run(async () => {
        try {
          const bal = await ledger.icrc1_balance_of({
            owner: acct.owner,
            subaccount: acct.subaccount,
          });
          results[idx] = { owner: acct.owner.toText(), subaccount: subaccountToHex(acct.subaccount), balance: bal };
        } catch (e) {
          results[idx] = { owner: acct.owner.toText(), subaccount: subaccountToHex(acct.subaccount), balance: 0n, error: String(e?.message || e) };
        }
        done++;
        if (done % PROGRESS_EVERY === 0) {
          const rate = (done / ((Date.now() - start) / 1000)).toFixed(1);
          log(`balance_of progress ${done}/${entries.length} rate=${rate}/s`);
        }
      })
    )
  );

  // 3) Filter, sort, sum.
  const nonZero = results.filter((r) => r.balance > 0n);
  nonZero.sort((a, b) => {
    if (a.owner < b.owner) return -1;
    if (a.owner > b.owner) return 1;
    return (a.subaccount || "") < (b.subaccount || "") ? -1 : 1;
  });
  const summed = nonZero.reduce((s, r) => s + r.balance, 0n);
  const sanity = summed === sourceSupply;
  log(`discovered ${entries.length} accounts, ${nonZero.length} have non-zero balance`);
  log(`sum(balance_of) = ${summed}, icrc1_total_supply = ${sourceSupply}, sanity_supply_match = ${sanity}`);
  if (!sanity) {
    const delta = summed - sourceSupply;
    log(`  delta = ${delta} (negative = on-chain supply higher; could be stranded mints from drift bug)`);
  }

  // 4) Write outputs.
  const ndjsonLines = nonZero
    .map((r) => JSON.stringify({ owner: r.owner, subaccount: r.subaccount, balance: r.balance.toString() }))
    .join("\n") + "\n";
  await writeFile("out/balance_snapshot.ndjson", ndjsonLines);

  const summary = {
    source_canister_id: canisterId.toText(),
    source_minting_account: mintingAccount
      ? { owner: mintingAccount.owner.toText(), subaccount: subaccountToHex(mintingAccount.subaccount) }
      : null,
    source_total_supply: sourceSupply.toString(),
    summed_snapshot_balance: summed.toString(),
    sanity_supply_match: sanity,
    holders_discovered: entries.length,
    holders_with_balance: nonZero.length,
  };
  await writeFile("out/04_summary.json", JSON.stringify(summary, null, 2));

  log(`-> out/balance_snapshot.ndjson`);
  log(`-> out/04_summary.json`);
}

function subaccountToHex(sub) {
  // sub is the Candid opt-encoded subaccount: [] (None) or [Uint8Array | number[]] (Some).
  if (!sub || sub.length === 0) return null;
  const bytes = sub[0];
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

main().catch((e) => {
  log(`FATAL: ${e?.stack || e}`);
  process.exit(1);
});
