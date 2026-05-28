#!/usr/bin/env node
// Deploy the migration orchestrator canister with the right init args:
//   - source_canister_id    = the icrc1 canister's id
//   - target_wasm_module    = vendor/icrc1-ledger-official.wasm.gz bytes
//   - target_init_template  = the rust ledger's Init record (sans initial_balances)
//   - expected_total_supply = current icrc1_total_supply on the source ledger
//   - page_size             = optional override
//
// Side effects:
//   - reads the source ledger's total_supply + minting_account to populate the template
//   - dfx canister create + install for migration_orchestrator
//
// Outputs:
//   out/orchestrator_init.bin     candid-encoded init args (for diff inspection)
//   out/orchestrator_deploy.json  summary

import { Actor } from "@dfinity/agent";
import { IDL } from "@dfinity/candid";
import { idlFactory as clownIdl } from "./lib/idl_clown.mjs";
import {
  localAgent,
  loadDfxIdentity,
  dfxCanisterId,
} from "./lib/agent.mjs";
import { log } from "./lib/io.mjs";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const FEE = process.env.FEE || "50000";
const TOKEN_SYMBOL = process.env.TOKEN_SYMBOL || "CLOWN";
const TOKEN_NAME = process.env.TOKEN_NAME || "Insane Clown Protocol";
const DECIMALS = parseInt(process.env.DECIMALS || "8", 10);
const TRIGGER_THRESHOLD = process.env.TRIGGER_THRESHOLD || "2000";
const ARCHIVE_CYCLES = process.env.ARCHIVE_CYCLES || "1000000000000";
const PAGE_SIZE = parseInt(process.env.PAGE_SIZE || "5000", 10);
const WITH_CYCLES = process.env.WITH_CYCLES || "10000000000000"; // 10 T

async function main() {
  const wasmPath = "vendor/icrc1-ledger-official.wasm.gz";
  if (!existsSync(wasmPath)) {
    log(`ERROR: ${wasmPath} missing — run scripts/00_fetch_rust_ledger.sh first`);
    process.exit(1);
  }

  const minter = loadDfxIdentity("minter");
  const sourceCanisterId = dfxCanisterId("icrc1", "local");

  // Query the source ledger for live state.
  const agent = await localAgent(minter);
  const source = Actor.createActor(clownIdl, { agent, canisterId: sourceCanisterId });
  const expectedSupply = await source.icrc1_total_supply();
  const mintingAccountOpt = await source.icrc1_minting_account();
  if (mintingAccountOpt.length === 0) {
    log(`ERROR: source ledger reports no minting_account`);
    process.exit(2);
  }
  const sourceMinting = mintingAccountOpt[0];
  log(`source: ${sourceCanisterId.toText()}`);
  log(`source minting_account: ${sourceMinting.owner.toText()}`);
  log(`source icrc1_total_supply: ${expectedSupply}`);

  // Build the orchestrator's InitArgs (Candid value).
  const wasmBytes = new Uint8Array(readFileSync(wasmPath));
  const initRecord = {
    source_canister_id: sourceCanisterId,
    target_wasm_module: wasmBytes,
    target_init_template: {
      minting_account: { owner: sourceMinting.owner, subaccount: sourceMinting.subaccount },
      fee_collector_account: [],
      transfer_fee: BigInt(FEE),
      decimals: [DECIMALS],
      max_memo_length: [256],
      token_symbol: TOKEN_SYMBOL,
      token_name: TOKEN_NAME,
      metadata: [],
      feature_flags: [{ icrc2: true }],
      archive_options: {
        num_blocks_to_archive: BigInt(TRIGGER_THRESHOLD),
        max_transactions_per_response: [],
        trigger_threshold: BigInt(TRIGGER_THRESHOLD),
        more_controller_ids: [],
        max_message_size_bytes: [2_000_000n],
        cycles_for_archive_creation: [BigInt(ARCHIVE_CYCLES)],
        node_max_memory_size_bytes: [3_221_225_472n],
        controller_id: sourceMinting.owner,
      },
      index_principal: [],
    },
    expected_total_supply: expectedSupply,
    page_size: [PAGE_SIZE],
  };

  // Define the orchestrator's InitArgs IDL inline so we can encode it.
  const InitArgsIdl = ({ IDL }) => {
    const Subaccount = IDL.Vec(IDL.Nat8);
    const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Subaccount) });
    const FeatureFlags = IDL.Record({ icrc2: IDL.Bool });
    const ArchiveOptions = IDL.Record({
      num_blocks_to_archive: IDL.Nat64,
      max_transactions_per_response: IDL.Opt(IDL.Nat64),
      trigger_threshold: IDL.Nat64,
      more_controller_ids: IDL.Opt(IDL.Vec(IDL.Principal)),
      max_message_size_bytes: IDL.Opt(IDL.Nat64),
      cycles_for_archive_creation: IDL.Opt(IDL.Nat64),
      node_max_memory_size_bytes: IDL.Opt(IDL.Nat64),
      controller_id: IDL.Principal,
    });
    const MetadataValue = IDL.Variant({
      Nat: IDL.Nat,
      Int: IDL.Int,
      Blob: IDL.Vec(IDL.Nat8),
      Text: IDL.Text,
    });
    const TargetInitTemplate = IDL.Record({
      minting_account: Account,
      fee_collector_account: IDL.Opt(Account),
      transfer_fee: IDL.Nat,
      decimals: IDL.Opt(IDL.Nat8),
      max_memo_length: IDL.Opt(IDL.Nat16),
      token_symbol: IDL.Text,
      token_name: IDL.Text,
      metadata: IDL.Vec(IDL.Tuple(IDL.Text, MetadataValue)),
      feature_flags: IDL.Opt(FeatureFlags),
      archive_options: ArchiveOptions,
      index_principal: IDL.Opt(IDL.Principal),
    });
    return IDL.Record({
      source_canister_id: IDL.Principal,
      target_wasm_module: IDL.Vec(IDL.Nat8),
      target_init_template: TargetInitTemplate,
      expected_total_supply: IDL.Nat,
      page_size: IDL.Opt(IDL.Nat32),
    });
  };

  const typeFactory = InitArgsIdl({ IDL });
  const encoded = IDL.encode([typeFactory], [initRecord]);
  writeFileSync("out/orchestrator_init.bin", Buffer.from(encoded));
  // dfx's --argument-type raw with --argument-file expects HEX text, not raw bytes.
  const hex = Buffer.from(encoded).toString("hex");
  writeFileSync("out/orchestrator_init.hex", hex);
  log(`-> out/orchestrator_init.bin (${encoded.byteLength} bytes) + .hex (${hex.length} chars)`);

  // Deploy: create (idempotent) + install via dfx.
  try {
    execSync(
      `dfx canister create migration_orchestrator --no-wallet --with-cycles ${WITH_CYCLES}`,
      { stdio: "inherit" },
    );
  } catch {}
  execSync(
    `dfx canister install migration_orchestrator --argument-file out/orchestrator_init.hex --argument-type raw --mode reinstall --yes --wasm vendor/migration_orchestrator.wasm.gz`,
    { stdio: "inherit" },
  );

  const orchId = dfxCanisterId("migration_orchestrator", "local");
  log(`migration_orchestrator id: ${orchId.toText()}`);

  writeFileSync(
    "out/orchestrator_deploy.json",
    JSON.stringify(
      {
        orchestrator_canister_id: orchId.toText(),
        source_canister_id: sourceCanisterId.toText(),
        source_minting_account: sourceMinting.owner.toText(),
        expected_total_supply: expectedSupply.toString(),
        page_size: PAGE_SIZE,
        init_args_bytes: encoded.byteLength,
      },
      null,
      2,
    ),
  );
  log(`-> out/orchestrator_deploy.json`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
