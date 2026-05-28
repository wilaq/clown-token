#!/usr/bin/env node
// Distribute CLOWN from the genesis holder via plain icrc1_transfer — no mint.
// This is how the rehearsal "loads up transactions" against the ORIGINAL,
// unmodified main-branch wasm (which has mint hard-disabled). The genesis
// holder (minter) starts with max_supply and transfers out to N test holders,
// who then transfer among themselves.
//
// Env:
//   N_TXS            total transfers to attempt (default 500)
//   N_RANDOM_HOLDERS in-process random recipients (default 200)
//   IN_FLIGHT        bounded concurrency (default 30)
//   FEE              transfer fee (default 50000)
//   GENESIS_IDENTITY dfx identity holding the genesis supply (default minter)
//
// Output: out/pre_upgrade_accounts.json — every principal we touched (genesis
// + holders), for the pre-upgrade snapshot in 09_seed_original.sh.

import { Actor } from "@dfinity/agent";
import { idlFactory } from "./lib/idl_clown.mjs";
import { localAgent, loadDfxIdentity, dfxCanisterId, randomEd25519 } from "./lib/agent.mjs";
import { log, ts } from "./lib/io.mjs";
import { createPool } from "./lib/pool.mjs";
import { openNdjson } from "./lib/io.mjs";
import { writeFile } from "node:fs/promises";

const N_TXS = parseInt(process.env.N_TXS || "500", 10);
const N_RANDOM_HOLDERS = parseInt(process.env.N_RANDOM_HOLDERS || "200", 10);
const IN_FLIGHT = parseInt(process.env.IN_FLIGHT || "30", 10);
const FEE = BigInt(process.env.FEE || "50000");
const GENESIS_IDENTITY = process.env.GENESIS_IDENTITY || "minter";
const SEED_PER_HOLDER = BigInt(process.env.SEED_PER_HOLDER || "5000000000000"); // 50k tokens @ 8 dec

async function main() {
  const genesis = loadDfxIdentity(GENESIS_IDENTITY);
  const canisterId = dfxCanisterId("icrc1", "local");
  const gAgent = await localAgent(genesis);
  const gActor = Actor.createActor(idlFactory, { agent: gAgent, canisterId });

  log(`genesis: ${genesis.getPrincipal().toText()}`);
  log(`profile: N_TXS=${N_TXS} N_RANDOM_HOLDERS=${N_RANDOM_HOLDERS} IN_FLIGHT=${IN_FLIGHT}`);

  // Build holder pool (random in-process identities). The genesis holder funds
  // each with an initial transfer, then they trade among themselves.
  const holders = [];
  for (let i = 0; i < N_RANDOM_HOLDERS; i++) {
    const id = randomEd25519();
    holders.push({ identity: id, principal: id.getPrincipal(), balance: 0n, actor: null });
  }

  const txLog = openNdjson("out/tx_log.ndjson");
  const txErr = openNdjson("out/tx_errors.ndjson");
  const pool = createPool(IN_FLIGHT);

  // Phase 1 — genesis funds each holder (transfer, not mint).
  log(`funding ${holders.length} holders from genesis`);
  let funded = 0;
  await Promise.all(holders.map((h) => pool.run(async () => {
    try {
      const res = await gActor.icrc1_transfer({
        from_subaccount: [], to: { owner: h.principal, subaccount: [] },
        amount: SEED_PER_HOLDER, fee: [FEE], memo: [], created_at_time: [],
      });
      if ("Ok" in res) { h.balance = SEED_PER_HOLDER; funded++; txLog.write({ kind: "fund", to: h.principal.toText(), amount: SEED_PER_HOLDER.toString(), ts: ts() }); }
      else txErr.write({ kind: "fund", err: stringify(res.Err) });
    } catch (e) { txErr.write({ kind: "fund", error: String(e?.message || e) }); }
  })));
  log(`funded ${funded}/${holders.length}`);

  // Phase 2 — random transfers among holders.
  const N_TRANSFERS = Math.max(0, N_TXS - funded);
  log(`${N_TRANSFERS} random transfers`);
  const actorOf = async (h) => {
    if (!h.actor) h.actor = Actor.createActor(idlFactory, { agent: await localAgent(h.identity), canisterId });
    return h.actor;
  };
  let ok = 0, err = 0;
  const start = Date.now();
  await Promise.all(Array.from({ length: N_TRANSFERS }, (_, i) => pool.run(async () => {
    const senders = holders.filter((h) => h.balance > FEE + 1n);
    if (senders.length === 0) { err++; return; }
    const src = senders[Math.floor(Math.random() * senders.length)];
    const dst = holders[Math.floor(Math.random() * holders.length)];
    if (dst.principal.toText() === src.principal.toText()) { err++; return; }
    const cap = src.balance - FEE - 1n;
    const amount = BigInt(Math.max(1, Math.floor(Number(cap > 1000000n ? 1000000n : cap) * Math.random())));
    try {
      const res = await (await actorOf(src)).icrc1_transfer({
        from_subaccount: [], to: { owner: dst.principal, subaccount: [] },
        amount, fee: [FEE], memo: [], created_at_time: [],
      });
      if ("Ok" in res) { src.balance -= amount + FEE; dst.balance += amount; ok++; txLog.write({ kind: "transfer", from: src.principal.toText(), to: dst.principal.toText(), amount: amount.toString(), ts: ts() }); }
      else { err++; txErr.write({ kind: "transfer", err: stringify(res.Err) }); }
    } catch (e) { err++; txErr.write({ kind: "transfer", error: String(e?.message || e) }); }
    if ((i + 1) % 100 === 0) log(`xfer ${i + 1}/${N_TRANSFERS} ok=${ok} err=${err} rate=${((i + 1) / ((Date.now() - start) / 1000)).toFixed(1)}/s`);
  })));
  log(`transfers done: ${ok} ok, ${err} err`);

  await Promise.all([txLog.close(), txErr.close()]);

  // Record every principal touched (genesis + holders) for the pre-upgrade snapshot.
  const accounts = [
    { principal: genesis.getPrincipal().toText() },
    ...holders.map((h) => ({ principal: h.principal.toText() })),
  ];
  await writeFile("out/pre_upgrade_accounts.json", JSON.stringify(accounts, null, 2));
  log(`-> out/pre_upgrade_accounts.json (${accounts.length} principals)`);
}

function stringify(v) {
  return JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() + "n" : val));
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
