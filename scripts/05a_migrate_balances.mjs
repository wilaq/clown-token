#!/usr/bin/env node
// Path A: derive final balances from the old ledger and seed a fresh dfinity rust
// icrc-ledger with `initial_balances`. New ledger starts at block 0, generating
// N synthetic mint blocks. Tx history is lost — this is the guaranteed-pass fallback.
//
// Inputs:  out/snapshot.ndjson, out/accounts.json, the local icrc1 canister
// Outputs:
//   out/init_icrc3_official.txt — candid init args
//   out/05a_summary.json
// Side effect:
//   creates and installs the canister `icrc3-official` (defined in dfx.json) locally

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { idlFactory as clownIdl } from "./lib/idl_clown.mjs";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log, loadJson } from "./lib/io.mjs";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const FEE = process.env.FEE || "50000";
const MAX_MESSAGE_BYTES = "2000000";
const TRIGGER = process.env.TRIGGER || "2000";
const ARCHIVE_CYCLES = process.env.ARCHIVE_CYCLES || "1000000000000"; // 1T

async function main() {
  const minterIdentity = loadDfxIdentity("minter");
  const minterPrincipal = minterIdentity.getPrincipal();
  const oldId = dfxCanisterId("icrc1", "local");

  const agent = await localAgent(minterIdentity);
  const ledger = Actor.createActor(clownIdl, { agent, canisterId: oldId });

  // 1) Build a balance map by querying the old ledger for every known account.
  const accounts = loadJson("out/accounts.json");
  log(`querying balances for ${accounts.length} principals on the old ledger`);
  const balances = [];
  let total = 0n;
  for (const a of accounts) {
    const p = Principal.fromText(a.principal);
    const bal = await ledger.icrc1_balance_of({ owner: p, subaccount: [] });
    if (bal > 0n) {
      balances.push({ principal: a.principal, balance: bal.toString() });
      total += bal;
    }
  }

  const onChainSupply = await ledger.icrc1_total_supply();
  log(`derived total = ${total}, on-chain total_supply = ${onChainSupply}, holders = ${balances.length}`);

  // 2) Render init args for the dfinity rust ledger. Note: the rust ledger candid uses
  //    a different shape than the motoko one. Fields differ across release tags; we use the
  //    common shape (token_symbol/name/decimals/transfer_fee/metadata/minting_account/
  //    initial_balances/archive_options/feature_flags). Adjust to match vendor/ledger.did.
  const balancesCandid = balances
    .map((b) =>
      `record { record { owner = principal "${b.principal}"; subaccount = null }; ${b.balance} : nat };`,
    )
    .join("\n        ");

  // dfx-installed-canister id will be assigned at install time; we use the test minter as
  // the archive controller for local testing.
  const archiveControllerPrincipal = minterPrincipal.toText();

  const initArgs = `(variant {
  Init = record {
    token_symbol = "CLOWN";
    token_name = "Insane Clown Protocol";
    decimals = opt (8 : nat8);
    transfer_fee = ${FEE} : nat;
    metadata = vec {};
    minting_account = record { owner = principal "${minterPrincipal.toText()}"; subaccount = null };
    initial_balances = vec {
        ${balancesCandid}
    };
    archive_options = record {
        num_blocks_to_archive = ${TRIGGER} : nat64;
        trigger_threshold = ${TRIGGER} : nat64;
        max_message_size_bytes = opt (${MAX_MESSAGE_BYTES} : nat64);
        cycles_for_archive_creation = opt (${ARCHIVE_CYCLES} : nat64);
        node_max_memory_size_bytes = opt (3221225472 : nat64);
        controller_id = principal "${archiveControllerPrincipal}";
        more_controller_ids = null;
    };
    feature_flags = opt record { icrc2 = true };
    fee_collector_account = null;
    max_memo_length = opt (256 : nat16);
    index_principal = null;
  }
})`;
  writeFileSync("out/init_icrc3_official.txt", initArgs);
  log(`-> out/init_icrc3_official.txt`);

  // 3) Deploy via dfx. Use `--mode reinstall` to support reruns.
  const wasm = "vendor/icrc1-ledger-official.wasm.gz";
  if (!existsSync(wasm)) {
    log(`ERROR: ${wasm} missing — run scripts/00_fetch_rust_ledger.sh first.`);
    process.exit(1);
  }

  log(`creating canister icrc3-official (if needed)`);
  try {
    execSync(`dfx canister create icrc3-official --no-wallet`, { stdio: "inherit" });
  } catch {
    // already exists
  }

  log(`installing wasm + args (this may take a minute)`);
  execSync(
    `dfx canister install icrc3-official --mode reinstall --argument-file out/init_icrc3_official.txt --wasm ${wasm} --yes`,
    { stdio: "inherit" },
  );

  // 4) Quick sanity check.
  const newId = dfxCanisterId("icrc3-official", "local");
  log(`icrc3-official canister id: ${newId.toText()}`);

  const summary = {
    canister_id: newId.toText(),
    holders_seeded: balances.length,
    expected_total_supply: total.toString(),
    on_chain_supply_old: onChainSupply.toString(),
    note: "initial_balances generates one synthetic mint block per holder; the new ledger starts at block 0.",
  };
  writeFileSync("out/05a_summary.json", JSON.stringify(summary, null, 2));
  log(`-> out/05a_summary.json`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
