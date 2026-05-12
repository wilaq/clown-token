#!/usr/bin/env node
// Generate ICRC-1 transfers against the local CLOWN ledger.
//
// Supports two profiles:
//   smoke (default): N_TXS=30, N_HOLDERS_SEED=5, N_RANDOM_HOLDERS=0
//   scale:           N_TXS=100000, N_HOLDERS_SEED=10, N_RANDOM_HOLDERS=10000
//
// The mint-bottleneck phase always runs single-source-multi-destination (the
// minter mints to each holder). The transfer phase distributes load across
// senders so the in-flight pool can saturate.
//
// Outputs:
//   out/tx_log.ndjson       — one line per successful tx
//   out/tx_errors.ndjson    — one line per failure (InsufficientFunds, etc.)
//   out/state_log.ndjson    — ledger state at intervals
//   out/accounts.json       — every principal we know about (includes minter)

import { Actor } from "@dfinity/agent";
import { idlFactory } from "./lib/idl_clown.mjs";
import {
  localAgent,
  loadDfxIdentity,
  dfxCanisterId,
  randomEd25519,
} from "./lib/agent.mjs";
import { openNdjson, log, ts } from "./lib/io.mjs";
import { createPool } from "./lib/pool.mjs";
import { execSync } from "node:child_process";
import { writeFile } from "node:fs/promises";

const N_TXS = parseInt(process.env.N_TXS || "30", 10);
const N_HOLDERS_SEED = parseInt(process.env.N_HOLDERS_SEED || "5", 10);
const N_RANDOM_HOLDERS = parseInt(process.env.N_RANDOM_HOLDERS || "0", 10);
const MINT_PER_HOLDER = BigInt(process.env.MINT_PER_HOLDER || "10000000000000");
const FEE = BigInt(process.env.FEE || "50000");
const IN_FLIGHT = parseInt(process.env.IN_FLIGHT || "50", 10);
const CHECK_EVERY = parseInt(process.env.CHECK_EVERY || String(Math.max(50, Math.floor(N_TXS / 50))), 10);
const PROGRESS_EVERY = parseInt(process.env.PROGRESS_EVERY || String(Math.max(50, Math.floor(N_TXS / 100))), 10);

const DFX_HOLDER_NAMES = ["alice", "bob", "carol", "dave", "erin", "frankid", "gina", "hank", "ivan", "judy"];

async function main() {
  const minter = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1", "local");
  log(`canister: ${canisterId.toText()}`);
  log(`minter:   ${minter.getPrincipal().toText()}`);
  log(`profile:  N_TXS=${N_TXS} N_HOLDERS_SEED=${N_HOLDERS_SEED} N_RANDOM_HOLDERS=${N_RANDOM_HOLDERS} IN_FLIGHT=${IN_FLIGHT}`);

  const minterAgent = await localAgent(minter);
  const minterActor = Actor.createActor(idlFactory, { agent: minterAgent, canisterId });

  // 1) Build the holder pool.
  //    Seeded dfx identities can both send and receive (have private keys).
  //    Random Ed25519 holders ALSO can send (we hold their keys in-process).
  const holders = [];
  for (let i = 0; i < N_HOLDERS_SEED && i < DFX_HOLDER_NAMES.length; i++) {
    const id = loadDfxIdentity(DFX_HOLDER_NAMES[i]);
    holders.push({ kind: "dfx", name: DFX_HOLDER_NAMES[i], identity: id, principal: id.getPrincipal(), balance: 0n });
  }
  for (let i = 0; i < N_RANDOM_HOLDERS; i++) {
    const id = randomEd25519();
    holders.push({ kind: "random", name: `r${i}`, identity: id, principal: id.getPrincipal(), balance: 0n });
  }
  log(`built holder pool: ${holders.length} total (${N_HOLDERS_SEED} dfx + ${N_RANDOM_HOLDERS} random)`);

  // 2) Mint phase. Single-source (minter) → many destinations, fanned via pool.
  const pool = createPool(IN_FLIGHT);
  const txLog = openNdjson("out/tx_log.ndjson");
  const txErrors = openNdjson("out/tx_errors.ndjson");
  const stateLog = openNdjson("out/state_log.ndjson");

  await snapshotState(minterActor, stateLog, canisterId, -1);

  log(`mint phase: ${holders.length} mints from minter`);
  let mintsOk = 0, mintsErr = 0;
  const mintStart = Date.now();
  await Promise.all(
    holders.map((h, i) =>
      pool.run(async () => {
        try {
          const res = await minterActor.mint({
            to: { owner: h.principal, subaccount: [] },
            amount: MINT_PER_HOLDER,
            memo: [],
            created_at_time: [],
          });
          if ("Ok" in res) {
            h.balance = MINT_PER_HOLDER;
            mintsOk++;
            txLog.write({
              i,
              kind: "mint",
              block_index: res.Ok.toString(),
              from: minter.getPrincipal().toText(),
              to: h.principal.toText(),
              amount: MINT_PER_HOLDER.toString(),
              fee: "0",
              ts: ts(),
            });
          } else {
            mintsErr++;
            txErrors.write({ i, kind: "mint", err: stringify(res.Err) });
          }
        } catch (e) {
          mintsErr++;
          txErrors.write({ i, kind: "mint", error: String(e?.message || e) });
        }
        if ((i + 1) % PROGRESS_EVERY === 0) {
          const rate = ((i + 1) / ((Date.now() - mintStart) / 1000)).toFixed(1);
          log(`mint i=${i + 1}/${holders.length} ok=${mintsOk} err=${mintsErr} rate=${rate}/s`);
        }
      })
    )
  );
  log(`mint phase done: ${mintsOk} ok, ${mintsErr} err in ${((Date.now() - mintStart) / 1000).toFixed(1)}s`);
  await snapshotState(minterActor, stateLog, canisterId, mintsOk);

  // 3) Transfer phase. Sender chosen from holders-with-balance; receiver from any holder.
  // Cache agents per holder lazily inside the task so we don't pre-build 10k agents.
  const senderActorCache = new Map();
  async function getActor(holder) {
    let actor = senderActorCache.get(holder.principal.toText());
    if (!actor) {
      const agent = await localAgent(holder.identity);
      actor = Actor.createActor(idlFactory, { agent, canisterId });
      senderActorCache.set(holder.principal.toText(), actor);
    }
    return actor;
  }

  const N_TRANSFERS = N_TXS - mintsOk;
  log(`transfer phase: ${N_TRANSFERS} transfers, ${holders.length} possible senders`);
  let txOk = 0, txErr = 0;
  const xferStart = Date.now();

  await Promise.all(
    Array.from({ length: N_TRANSFERS }, (_, i) =>
      pool.run(async () => {
        // Pick a sender that has enough balance.
        let src = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          const cand = holders[Math.floor(Math.random() * holders.length)];
          if (cand.balance > FEE + 1n) { src = cand; break; }
        }
        if (!src) {
          txErrors.write({ i, kind: "transfer", error: "no sender with balance after 5 attempts" });
          txErr++;
          return;
        }
        const dst = holders[Math.floor(Math.random() * holders.length)];
        if (dst.principal.toText() === src.principal.toText()) {
          // ICRC-1 rejects from==to; skip retry, just count as err
          txErrors.write({ i, kind: "transfer", error: "src==dst skip" });
          txErr++;
          return;
        }
        // Random amount between 1 and src.balance/2 (avoid draining sender)
        const cap = src.balance - FEE - 1n;
        const amount = BigInt(Math.max(1, Math.floor(Number(cap > 1000000n ? 1000000n : cap) * Math.random())));
        try {
          const actor = await getActor(src);
          const res = await actor.icrc1_transfer({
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
            txOk++;
            txLog.write({
              i,
              kind: "transfer",
              block_index: res.Ok.toString(),
              from: src.principal.toText(),
              to: dst.principal.toText(),
              amount: amount.toString(),
              fee: FEE.toString(),
              ts: ts(),
            });
          } else {
            txErr++;
            txErrors.write({ i, kind: "transfer", from: src.principal.toText(), err: stringify(res.Err) });
          }
        } catch (e) {
          txErr++;
          txErrors.write({ i, kind: "transfer", from: src.principal.toText(), error: String(e?.message || e) });
        }
        if ((i + 1) % PROGRESS_EVERY === 0) {
          const rate = ((i + 1) / ((Date.now() - xferStart) / 1000)).toFixed(1);
          log(`xfer i=${i + 1}/${N_TRANSFERS} ok=${txOk} err=${txErr} rate=${rate}/s in_flight=${pool.inFlight}`);
        }
        if ((i + 1) % CHECK_EVERY === 0) {
          await snapshotState(minterActor, stateLog, canisterId, mintsOk + i + 1);
        }
      })
    )
  );

  log(`transfer phase done: ${txOk} ok, ${txErr} err in ${((Date.now() - xferStart) / 1000).toFixed(1)}s`);

  await snapshotState(minterActor, stateLog, canisterId, mintsOk + txOk);
  await Promise.all([txLog.close(), txErrors.close(), stateLog.close()]);

  // 4) Accounts snapshot for the downstream balance-snapshot script.
  //    Always include the minter.
  const accountsSnapshot = [
    { principal: minter.getPrincipal().toText(), last_known_balance: "unknown" },
    ...holders.map((h) => ({
      principal: h.principal.toText(),
      last_known_balance: h.balance.toString(),
    })),
  ];
  await writeFile("out/accounts.json", JSON.stringify(accountsSnapshot, null, 2));
  log(`-> out/accounts.json (${accountsSnapshot.length} principals)`);
  log(`done: ${mintsOk + txOk} total successful txs (mints ${mintsOk} + transfers ${txOk})`);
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
