#!/usr/bin/env node
// Generate N random ICRC-1 transfers against the local CLOWN ledger.
// Logs every tx to out/tx_log.ndjson and snapshots ledger state every CHECK_EVERY txs.
//
// Goals:
//   1. Mint to a fixed set of test identities (alice .. judy) at startup.
//   2. Drive >2000 successful transfers so the ledger tries to spawn an archive
//      under cycle-starvation (script 02 deploys with --with-cycles 300B).
//   3. Capture the silent-failure symptom: get_total_tx climbs, get_archive_stored_txs stays at 0.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { idlFactory } from "./lib/idl_clown.mjs";
import {
  localAgent,
  loadDfxIdentity,
  dfxCanisterId,
  randomEd25519,
  principalText,
} from "./lib/agent.mjs";
import { openNdjson, log, ts } from "./lib/io.mjs";
import { execSync } from "node:child_process";

const N_TXS = parseInt(process.env.N_TXS || "10000", 10);
const N_HOLDERS_SEED = parseInt(process.env.N_HOLDERS_SEED || "10", 10);
const MINT_PER_HOLDER = BigInt(process.env.MINT_PER_HOLDER || "10000000000000"); // 100k tokens at 8 decimals
const FRESH_DST_PROB = parseFloat(process.env.FRESH_DST_PROB || "0.3");
const FEE = BigInt(process.env.FEE || "50000");
const CHECK_EVERY = parseInt(process.env.CHECK_EVERY || "50", 10);

const HOLDER_NAMES = ["alice", "bob", "carol", "dave", "erin", "frankid", "gina", "hank", "ivan", "judy"];

async function main() {
  const minter = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1", "local");
  log(`canister: ${canisterId.toText()}`);
  log(`minter:   ${minter.getPrincipal().toText()}`);

  const minterAgent = await localAgent(minter);
  const minterActor = Actor.createActor(idlFactory, { agent: minterAgent, canisterId });

  // 1) Seed the test holders via mint.
  const holders = [];
  for (let i = 0; i < N_HOLDERS_SEED && i < HOLDER_NAMES.length; i++) {
    const id = loadDfxIdentity(HOLDER_NAMES[i]);
    holders.push({ name: HOLDER_NAMES[i], identity: id, principal: id.getPrincipal() });
  }

  log(`seeding ${holders.length} holders with ${MINT_PER_HOLDER} each`);
  for (const h of holders) {
    const res = await minterActor.mint({
      to: { owner: h.principal, subaccount: [] },
      amount: MINT_PER_HOLDER,
      memo: [],
      created_at_time: [],
    });
    if ("Err" in res) {
      log(`mint to ${h.name} failed: ${stringify(res.Err)}`);
      process.exit(1);
    }
    log(`minted to ${h.name} @ block ${res.Ok}`);
  }

  // 2) Set up agents per holder so we can do transfers AS them.
  for (const h of holders) {
    h.agent = await localAgent(h.identity);
    h.actor = Actor.createActor(idlFactory, { agent: h.agent, canisterId });
    h.balance = MINT_PER_HOLDER;
  }
  // Pool of all known accounts (start with seeded holders; grow as fresh ones are created).
  const accounts = holders.map((h) => ({
    principal: h.principal,
    balance: h.balance,
    canSend: true,
    actor: h.actor,
  }));

  // 3) Loop.
  const txLog = openNdjson("out/tx_log.ndjson");
  const txErrors = openNdjson("out/tx_errors.ndjson");
  const stateLog = openNdjson("out/state_log.ndjson");

  await snapshotState(minterActor, stateLog, canisterId, -1);

  let logged = 0;
  for (let i = 0; i < N_TXS; i++) {
    // pick a sender with enough balance
    const senders = accounts.filter((a) => a.canSend && a.balance > FEE + 1n);
    if (senders.length === 0) {
      log(`no senders left at i=${i}, stopping early`);
      break;
    }
    const src = senders[Math.floor(Math.random() * senders.length)];

    // pick dst: fresh or existing
    let dst;
    if (Math.random() < FRESH_DST_PROB) {
      const id = randomEd25519();
      const p = id.getPrincipal();
      dst = { principal: p, balance: 0n, canSend: false }; // fresh accounts are receive-only
      accounts.push(dst);
    } else {
      dst = accounts[Math.floor(Math.random() * accounts.length)];
    }

    const maxAmt = src.balance - FEE - 1n;
    if (maxAmt <= 0n) {
      src.canSend = false;
      continue;
    }
    const amount = BigInt(Math.max(1, Math.floor(Number(maxAmt) * Math.random())));

    try {
      const res = await src.actor.icrc1_transfer({
        from_subaccount: [],
        to: { owner: dst.principal, subaccount: [] },
        amount,
        fee: [FEE],
        memo: [],
        created_at_time: [],
      });
      if ("Ok" in res) {
        src.balance -= amount + FEE;
        dst.balance += amount;
        if (!dst.actor && dst.canSend) {
          // already has actor
        }
        txLog.write({
          i,
          block_index: res.Ok.toString(),
          from: src.principal.toText(),
          to: dst.principal.toText(),
          amount: amount.toString(),
          fee: FEE.toString(),
          ts: ts(),
        });
        logged++;
      } else {
        txErrors.write({ i, from: src.principal.toText(), err: stringify(res.Err) });
      }
    } catch (e) {
      txErrors.write({ i, from: src.principal.toText(), error: String(e?.message || e) });
    }

    if ((i + 1) % CHECK_EVERY === 0) {
      await snapshotState(minterActor, stateLog, canisterId, i);
      log(`progress i=${i + 1} logged=${logged} accounts=${accounts.length}`);
    }
  }

  await snapshotState(minterActor, stateLog, canisterId, N_TXS);
  await Promise.all([txLog.close(), txErrors.close(), stateLog.close()]);
  log(`done: ${logged} successful txs logged to out/tx_log.ndjson`);

  // Also dump known accounts so step 4/5 can balance-check by principal.
  // Include the minter (which holds residual supply after seeding mints) so the
  // balance-only migration in step 5a captures total supply, not just holders.
  const minterBalance = await minterActor.icrc1_balance_of({
    owner: minter.getPrincipal(),
    subaccount: [],
  });
  const accountsSnapshot = [
    { principal: minter.getPrincipal().toText(), last_known_balance: minterBalance.toString() },
    ...accounts.map((a) => ({
      principal: a.principal.toText(),
      last_known_balance: a.balance.toString(),
    })),
  ];
  await import("node:fs/promises").then((m) =>
    m.writeFile("out/accounts.json", JSON.stringify(accountsSnapshot, null, 2)),
  );
  log(`-> out/accounts.json (${accountsSnapshot.length} principals, includes minter)`);
}

async function snapshotState(actor, stateLog, canisterId, atTxIdx) {
  let totalTx = -1n, archiveTx = -1n, supply = -1n;
  try { totalTx = await actor.get_total_tx(); } catch {}
  try { archiveTx = await actor.get_archive_stored_txs(); } catch {}
  try { supply = await actor.icrc1_total_supply(); } catch {}
  let cyclesStr = "";
  try {
    cyclesStr = execSync(`dfx canister status ${canisterId.toText()} 2>&1`, { encoding: "utf8" });
  } catch (e) {
    cyclesStr = String(e?.message || e);
  }
  const cyclesMatch = cyclesStr.match(/Balance:\s+([0-9_,]+)\s+Cycles/);
  const cycles = cyclesMatch ? cyclesMatch[1].replace(/[_,]/g, "") : null;
  stateLog.write({
    at_tx_idx: atTxIdx,
    ts: ts(),
    total_tx: totalTx.toString(),
    archive_stored_txs: archiveTx.toString(),
    total_supply: supply.toString(),
    cycles,
  });
}

function stringify(v) {
  return JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() + "n" : val));
}

main().catch((e) => {
  log(`FATAL: ${e?.stack || e}`);
  process.exit(1);
});
