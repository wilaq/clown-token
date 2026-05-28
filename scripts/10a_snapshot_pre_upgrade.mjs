#!/usr/bin/env node
// Snapshot every known holder's authoritative balance + the ledger's metadata
// and total supply BEFORE the in-place upgrade, so 10b can prove the upgrade
// preserved state. Reads out/pre_upgrade_accounts.json (from 09b_distribute).
// Writes out/pre_upgrade_state.json.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { idlFactory } from "./lib/idl_clown.mjs";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log, loadJson } from "./lib/io.mjs";
import { createPool } from "./lib/pool.mjs";
import { writeFileSync } from "node:fs";

async function main() {
  const id = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1", "local");
  const ledger = Actor.createActor(idlFactory, { agent: await localAgent(id), canisterId });

  const accounts = loadJson("out/pre_upgrade_accounts.json");
  const supply = await ledger.icrc1_total_supply();
  const metadata = await ledger.icrc1_metadata();
  const hasLogo = metadata.some(([k]) => k === "icrc1:logo");

  const pool = createPool(100);
  const balances = {};
  let nonzero = 0;
  await Promise.all(accounts.map((a) => pool.run(async () => {
    const p = Principal.fromText(a.principal);
    const bal = await ledger.icrc1_balance_of({ owner: p, subaccount: [] });
    balances[a.principal] = bal.toString();
    if (bal > 0n) nonzero++;
  })));

  const out = {
    canister_id: canisterId.toText(),
    total_supply: supply.toString(),
    has_logo: hasLogo,
    holders_checked: accounts.length,
    holders_nonzero: nonzero,
    balances,
  };
  writeFileSync("out/pre_upgrade_state.json", JSON.stringify(out, null, 2));
  log(`-> out/pre_upgrade_state.json (supply=${supply}, ${nonzero} non-zero holders, logo=${hasLogo})`);
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
