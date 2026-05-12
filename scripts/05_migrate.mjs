#!/usr/bin/env node
// Migrate the balance snapshot to a fresh dfinity rust icrc-ledger.
//
// Inputs:
//   out/balance_snapshot.ndjson — one entry per holder (from script 04)
//   out/04_summary.json         — includes source_minting_account
//   vendor/icrc1-ledger-official.wasm.gz — rust ledger wasm (from script 00)
//   vendor/ledger.did           — rust ledger candid (from script 00)
//
// Side effect: creates/reinstalls the `icrc3-official` canister locally with
// the snapshot encoded as initial_balances. The new ledger's minting_account
// matches the source ledger's.
//
// Output: out/init_icrc3.txt, out/05_summary.json.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import {
  localAgent,
  loadDfxIdentity,
  dfxCanisterId,
} from "./lib/agent.mjs";
import { log, loadJson, readNdjson } from "./lib/io.mjs";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const FEE = process.env.FEE || "50000";
const TRIGGER_THRESHOLD = process.env.TRIGGER_THRESHOLD || "2000";
const MAX_MESSAGE_BYTES = process.env.MAX_MESSAGE_BYTES || "2000000";
const ARCHIVE_CYCLES = process.env.ARCHIVE_CYCLES || "1000000000000"; // 1T
const NODE_MAX_MEMORY = process.env.NODE_MAX_MEMORY || "3221225472"; // 3 GiB
const TOKEN_SYMBOL = process.env.TOKEN_SYMBOL || "CLOWN";
const TOKEN_NAME = process.env.TOKEN_NAME || "Insane Clown Protocol";
const DECIMALS = process.env.DECIMALS || "8";
const WITH_CYCLES = process.env.WITH_CYCLES || "10000000000000"; // 10T

const balanceIdl = ({ IDL }) => {
  const Subaccount = IDL.Vec(IDL.Nat8);
  const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Subaccount) });
  return IDL.Service({
    icrc1_balance_of: IDL.Func([Account], [IDL.Nat], ["query"]),
    icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
  });
};

async function main() {
  const wasm = "vendor/icrc1-ledger-official.wasm.gz";
  if (!existsSync(wasm)) {
    log(`ERROR: ${wasm} missing — run scripts/00_fetch_rust_ledger.sh first.`);
    process.exit(1);
  }

  // 1) Load snapshot + summary.
  const snapshot = readNdjson("out/balance_snapshot.ndjson");
  if (snapshot.length === 0) {
    log(`ERROR: out/balance_snapshot.ndjson is empty. Did scripts/04_snapshot_balances.mjs run?`);
    process.exit(1);
  }
  const summary = loadJson("out/04_summary.json");

  log(`snapshot has ${snapshot.length} non-zero balance entries`);

  // 2) Resolve minting_account. Prefer source ledger's minting_account; fall
  //    back to the local test minter identity if 04_summary somehow lacks it.
  let mintingPrincipal;
  let mintingSubaccount = null;
  if (summary.source_minting_account?.owner) {
    mintingPrincipal = summary.source_minting_account.owner;
    mintingSubaccount = summary.source_minting_account.subaccount; // hex string or null
    log(`minting_account from source: ${mintingPrincipal}${mintingSubaccount ? " (with subaccount)" : ""}`);
  } else {
    const minter = loadDfxIdentity("minter");
    mintingPrincipal = minter.getPrincipal().toText();
    log(`minting_account fallback: ${mintingPrincipal} (local minter)`);
  }

  // 3) Build init args candid.
  const initialBalancesCandid = snapshot
    .map((row) => {
      const subCandid = row.subaccount === null
        ? "subaccount = null"
        : `subaccount = opt vec { ${hexToBlobNats(row.subaccount)} }`;
      return `record { record { owner = principal "${row.owner}"; ${subCandid} }; ${row.balance} : nat }`;
    })
    .join(";\n        ") + ";";

  const mintingSubCandid = mintingSubaccount === null || mintingSubaccount === undefined
    ? "subaccount = null"
    : `subaccount = opt vec { ${hexToBlobNats(mintingSubaccount)} }`;

  const initArgs = `(variant {
  Init = record {
    token_symbol = "${TOKEN_SYMBOL}";
    token_name = "${TOKEN_NAME}";
    decimals = opt (${DECIMALS} : nat8);
    transfer_fee = ${FEE} : nat;
    metadata = vec {};
    minting_account = record { owner = principal "${mintingPrincipal}"; ${mintingSubCandid} };
    initial_balances = vec {
        ${initialBalancesCandid}
    };
    archive_options = record {
        num_blocks_to_archive = ${TRIGGER_THRESHOLD} : nat64;
        max_transactions_per_response = null;
        trigger_threshold = ${TRIGGER_THRESHOLD} : nat64;
        max_message_size_bytes = opt (${MAX_MESSAGE_BYTES} : nat64);
        cycles_for_archive_creation = opt (${ARCHIVE_CYCLES} : nat64);
        node_max_memory_size_bytes = opt (${NODE_MAX_MEMORY} : nat64);
        controller_id = principal "${mintingPrincipal}";
        more_controller_ids = null;
    };
    feature_flags = opt record { icrc2 = true };
    fee_collector_account = null;
    max_memo_length = opt (256 : nat16);
    index_principal = null;
  }
})`;
  writeFileSync("out/init_icrc3.txt", initArgs);
  log(`-> out/init_icrc3.txt (${initArgs.length} bytes; ${snapshot.length} initial_balances entries)`);

  // 4) Create + install.
  try {
    execSync(`dfx canister create icrc3-official --no-wallet --with-cycles ${WITH_CYCLES}`, { stdio: "inherit" });
  } catch {
    // already created — top up if needed
    try {
      execSync(`dfx canister deposit-cycles ${WITH_CYCLES} icrc3-official`, { stdio: "inherit" });
    } catch (e) {
      log(`warn: could not deposit cycles (may already be funded): ${e?.message || e}`);
    }
  }

  log(`installing wasm + args (init args are ${initArgs.length} bytes)`);
  execSync(
    `dfx canister install icrc3-official --mode reinstall --argument-file out/init_icrc3.txt --wasm ${wasm} --yes`,
    { stdio: "inherit" },
  );

  const newId = dfxCanisterId("icrc3-official", "local");
  log(`icrc3-official canister id: ${newId.toText()}`);

  // 5) Verify the install matches the snapshot.
  const minterIdentity = loadDfxIdentity("minter");
  const agent = await localAgent(minterIdentity);
  const ledger = Actor.createActor(balanceIdl, { agent, canisterId: newId });
  const newSupply = await ledger.icrc1_total_supply();
  const expectedSupply = BigInt(summary.summed_snapshot_balance);
  const supplyMatch = newSupply === expectedSupply;

  log(`new ledger icrc1_total_supply = ${newSupply}`);
  log(`expected (sum of snapshot)    = ${expectedSupply}`);
  log(`install supply_match = ${supplyMatch}`);

  const out = {
    canister_id: newId.toText(),
    holders_seeded: snapshot.length,
    expected_total_supply: expectedSupply.toString(),
    new_total_supply: newSupply.toString(),
    install_supply_match: supplyMatch,
    init_args_bytes: initArgs.length,
  };
  writeFileSync("out/05_summary.json", JSON.stringify(out, null, 2));
  log(`-> out/05_summary.json`);

  if (!supplyMatch) {
    log(`FAIL: new ledger supply ${newSupply} != expected ${expectedSupply}`);
    process.exit(2);
  }
}

function hexToBlobNats(hex) {
  if (!hex) return "";
  const parts = [];
  for (let i = 0; i < hex.length; i += 2) {
    parts.push(`${parseInt(hex.slice(i, i + 2), 16)} : nat8`);
  }
  return parts.join("; ");
}

main().catch((e) => {
  log(`FATAL: ${e?.stack || e}`);
  process.exit(1);
});
