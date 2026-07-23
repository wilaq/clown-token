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
import { Principal } from "@dfinity/principal";
import { idlFactory as clownIdl } from "./lib/idl_clown.mjs";
import {
  localAgent,
  loadDfxIdentity,
  dfxCanisterId,
  dfxNetworkFlag,
  DFX_NETWORK,
} from "./lib/agent.mjs";
import { log } from "./lib/io.mjs";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

// The principal that created (and controls) the orchestrator — the active dfx
// identity. Must match what 07_execute_migration.mjs calls with.
function dfxControllerPrincipal() {
  return Principal.fromText(
    execSync(`dfx identity get-principal ${IDENTITY ? `--identity ${IDENTITY}` : ""}`, { encoding: "utf8" }).trim(),
  );
}

// Identity for both the source-ledger queries and the dfx create/install
// calls. Defaults to the active dfx identity; a mainnet run sets
// IDENTITY=launch. (The old hardcoded "minter" only existed on rehearsal
// machines.)
const IDENTITY = process.env.IDENTITY || "";
function queryIdentityName() {
  if (IDENTITY) return IDENTITY;
  return execSync("dfx identity whoami", { encoding: "utf8" }).trim();
}

// Map a motoko icrc1_metadata Value variant to the rust MetadataValue variant.
// Candid-decoded variants arrive as { Text: "..."} / { Nat: 1n } / etc.
function mapMetadataValue(v) {
  if ("Text" in v) return { Text: v.Text };
  if ("Nat" in v) return { Nat: v.Nat };
  if ("Int" in v) return { Int: v.Int };
  if ("Blob" in v) return { Blob: v.Blob };
  throw new Error(`unknown metadata value variant: ${JSON.stringify(Object.keys(v))}`);
}

const FEE = process.env.FEE || "50000";
const TOKEN_SYMBOL = process.env.TOKEN_SYMBOL || "CLOWN";
const TOKEN_NAME = process.env.TOKEN_NAME || "Insane Clown Protocol";
const DECIMALS = parseInt(process.env.DECIMALS || "8", 10);
const TRIGGER_THRESHOLD = process.env.TRIGGER_THRESHOLD || "2000";
// Floor matches the rust ledger's MIN_CYCLES_FOR_ARCHIVE_CREATION = 4.5 T
// (rs/ledger_suite/common/ledger_canister_core/src/archive.rs:349). Anything
// below traps on the first archive auto-spawn AFTER finalize_migration has
// locked the ledger — at which point archive_options is immutable and there
// is no rollback. Setting 5 T here gives a small safety margin.
const ARCHIVE_CYCLES = process.env.ARCHIVE_CYCLES || "5000000000000";
// Cycles allocated to the bridge canister at creation time. The bridge serves
// composite-query traffic for years after migration; once its controllership
// is blackholed or handed to the SNS, the only top-up path is
// `deposit_cycles`. 20 T is multi-year supply at any plausible query rate
// (composite queries ≈ 100 K cycles each; 20 T = 200 million queries). The
// runbook's proposal #3 should set the SNS as the long-term top-up authority.
const BRIDGE_WITH_CYCLES = process.env.BRIDGE_WITH_CYCLES || "20000000000000";
const PAGE_SIZE = parseInt(process.env.PAGE_SIZE || "5000", 10);
const WITH_CYCLES = process.env.WITH_CYCLES || "10000000000000"; // 10 T

// (Block-index-continuity) When WITH_BRIDGE=1, this script:
//   1. dfx canister create clown_archive_bridge (idempotent)
//   2. transfers the bridge's sole controller to the orchestrator (so the
//      orchestrator can install_code on it during its Bridging phase)
//   3. reads vendor/clown_archive_bridge.wasm.gz into bridge_wasm_module
//   4. passes bridge_canister_id + bridge_wasm_module into the orchestrator
//      init record.
// When unset, the orchestrator runs the original (no-bridge) flow.
const WITH_BRIDGE = process.env.WITH_BRIDGE === "1";
const BRIDGE_WASM_PATH = "vendor/clown_archive_bridge.wasm.gz";

async function main() {
  // Prefer the CLOWN-patched ledger (adds pause + chunked import_balances +
  // finalize_migration + custom queries — required by the new flow). Fall
  // back to the stock dfinity wasm only for legacy-baseline runs where none
  // of the patched-only flow is exercised. Build the patched one with
  // scripts/00c_build_patched_rust_ledger.sh; the stock one is fetched by
  // scripts/00_fetch_rust_ledger.sh.
  const wasmPath = existsSync("vendor/icrc1-ledger-clown.wasm.gz")
    ? "vendor/icrc1-ledger-clown.wasm.gz"
    : "vendor/icrc1-ledger-official.wasm.gz";
  if (!existsSync(wasmPath)) {
    log(`ERROR: ${wasmPath} missing — run scripts/00c_build_patched_rust_ledger.sh or scripts/00_fetch_rust_ledger.sh`);
    process.exit(1);
  }
  log(`target ledger wasm: ${wasmPath}`);

  const queryId = loadDfxIdentity(queryIdentityName());
  // SOURCE_CANISTER_NAME lets the synthetic-history rehearsal target a mock
  // (mock_source_clown) instead of the real icrc1 canister. Default keeps the
  // existing flow working untouched.
  const sourceCanisterName = process.env.SOURCE_CANISTER_NAME || "icrc1";
  const sourceCanisterId = dfxCanisterId(sourceCanisterName);

  // Query the source ledger for its live, authoritative parameters. (D2) We
  // capture symbol/name/fee/decimals and metadata FROM THE SOURCE rather than
  // hardcoding, so the migrated ledger can't silently differ.
  const agent = await localAgent(queryId);
  const source = Actor.createActor(clownIdl, { agent, canisterId: sourceCanisterId });
  const expectedSupply = await source.icrc1_total_supply();
  const srcSymbol = process.env.TOKEN_SYMBOL || (await source.icrc1_symbol());
  const srcName = process.env.TOKEN_NAME || (await source.icrc1_name());
  const srcFee = process.env.FEE ? BigInt(process.env.FEE) : await source.icrc1_fee();
  const srcDecimals = process.env.DECIMALS ? parseInt(process.env.DECIMALS, 10) : (await source.icrc1_decimals());
  const srcMetadata = await source.icrc1_metadata();

  // (D1) Forward only the non-standard / logo metadata entries; the rust init
  // sets icrc1:name|symbol|decimals|fee from its dedicated fields, so re-passing
  // them in metadata would be redundant. The logo is the key thing to preserve.
  const STANDARD_KEYS = new Set(["icrc1:name", "icrc1:symbol", "icrc1:decimals", "icrc1:fee"]);
  const fwdMetadata = [];
  let logoFound = false;
  for (const [k, v] of srcMetadata) {
    if (STANDARD_KEYS.has(k)) continue;
    if (k === "icrc1:logo") logoFound = true;
    // v is a candid Value variant: {Text}/{Nat}/{Int}/{Blob}. Map to MetadataValue.
    fwdMetadata.push([k, mapMetadataValue(v)]);
  }
  log(`source params: symbol=${srcSymbol} name="${srcName}" fee=${srcFee} decimals=${srcDecimals} logo=${logoFound}`);

  // (D3) The new ledger's minting account. Default to a blackhole principal so
  // mint stays neutralized (the rust ledger lets minting_account mint, unlike
  // the motoko ledger; and minting_account is NOT changeable after install).
  // Override with NEW_MINTING_ACCOUNT only if the DAO deliberately wants mint.
  const BLACKHOLE = process.env.NEW_MINTING_ACCOUNT || "e3mmv-5qaaa-aaaah-aadma-cai";
  const newMintingOwner = Principal.fromText(BLACKHOLE);
  log(`new ledger minting_account: ${BLACKHOLE} ${process.env.NEW_MINTING_ACCOUNT ? "(override)" : "(blackhole default — mint neutralized)"}`);

  // (A1) Operator checkpoint. Optional. Arm it (capture live supply) only when
  // this script runs immediately before execute, after all traffic; otherwise
  // leave it None and rely on the always-on summed==live-supply hard gate.
  const armCheckpoint = process.env.ARM_CHECKPOINT === "1";
  const expectedTotalSupply = armCheckpoint ? [expectedSupply] : [];

  // (E1) Authorize the current dfx identity (the one that created the
  // orchestrator) as an explicit controller, in addition to canister_status.
  const expectedController = [dfxControllerPrincipal()];

  log(`source: ${sourceCanisterId.toText()}`);
  log(`source icrc1_total_supply: ${expectedSupply} (checkpoint armed: ${armCheckpoint})`);

  // ---- bridge pre-allocation (block-index continuity) ----
  let bridgeCanisterId = null;
  let bridgeWasmBytes = null;
  if (WITH_BRIDGE) {
    if (!existsSync(BRIDGE_WASM_PATH)) {
      log(`ERROR: WITH_BRIDGE=1 but ${BRIDGE_WASM_PATH} missing — build it via 'moc -c canisters/clown_archive_bridge/Bridge.mo -o .out/bridge.wasm && gzip -k .out/bridge.wasm && cp .out/bridge.wasm.gz vendor/clown_archive_bridge.wasm.gz'`);
      process.exit(1);
    }
    bridgeWasmBytes = new Uint8Array(readFileSync(BRIDGE_WASM_PATH));
    // Create the bridge canister id up-front so we can pass it into the
    // orchestrator's init record. Idempotent. `--with-cycles` is set so the
    // bridge has runway from the moment it's installed — install_code itself
    // does not move cycles, and there's no other top-up step in the
    // migration flow.
    try {
      execSync(
        `dfx canister ${dfxNetworkFlag()} create clown_archive_bridge --no-wallet --with-cycles ${BRIDGE_WITH_CYCLES}`,
        { stdio: "inherit" },
      );
    } catch {}
    bridgeCanisterId = dfxCanisterId("clown_archive_bridge");
    log(`bridge canister id: ${bridgeCanisterId.toText()} (wasm ${bridgeWasmBytes.byteLength} B)`);
  } else {
    log(`bridge: disabled (set WITH_BRIDGE=1 to enable block-index continuity)`);
  }

  // Build the orchestrator's InitArgs (Candid value).
  const wasmBytes = new Uint8Array(readFileSync(wasmPath));
  const initRecord = {
    source_canister_id: sourceCanisterId,
    target_wasm_module: wasmBytes,
    target_init_template: {
      minting_account: { owner: newMintingOwner, subaccount: [] },
      fee_collector_account: [],
      transfer_fee: srcFee,
      decimals: [srcDecimals],
      max_memo_length: [256],
      token_symbol: srcSymbol,
      token_name: srcName,
      metadata: fwdMetadata,
      feature_flags: [{ icrc2: true }],
      archive_options: {
        num_blocks_to_archive: BigInt(TRIGGER_THRESHOLD),
        max_transactions_per_response: [],
        trigger_threshold: BigInt(TRIGGER_THRESHOLD),
        more_controller_ids: [],
        max_message_size_bytes: [2_000_000n],
        cycles_for_archive_creation: [BigInt(ARCHIVE_CYCLES)],
        node_max_memory_size_bytes: [3_221_225_472n],
        controller_id: newMintingOwner,
      },
      index_principal: [],
    },
    expected_total_supply: expectedTotalSupply,
    expected_controller: expectedController,
    page_size: [PAGE_SIZE],
    max_install_arg_bytes: [],
    bridge_wasm_module: bridgeWasmBytes ? [bridgeWasmBytes] : [],
    bridge_canister_id: bridgeCanisterId ? [bridgeCanisterId] : [],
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
      expected_total_supply: IDL.Opt(IDL.Nat),
      expected_controller: IDL.Opt(IDL.Principal),
      page_size: IDL.Opt(IDL.Nat32),
      max_install_arg_bytes: IDL.Opt(IDL.Nat64),
      bridge_wasm_module: IDL.Opt(IDL.Vec(IDL.Nat8)),
      bridge_canister_id: IDL.Opt(IDL.Principal),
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
      `dfx canister ${dfxNetworkFlag()} create migration_orchestrator --no-wallet --with-cycles ${WITH_CYCLES}`,
      { stdio: "inherit" },
    );
  } catch {}
  execSync(
    `dfx canister ${dfxNetworkFlag()} install migration_orchestrator --argument-file out/orchestrator_init.hex --argument-type raw --mode reinstall --yes --wasm vendor/migration_orchestrator.wasm.gz`,
    { stdio: "inherit" },
  );

  const orchId = dfxCanisterId("migration_orchestrator");
  log(`migration_orchestrator id: ${orchId.toText()}`);

  // Transfer bridge controllership to the orchestrator. The orchestrator
  // calls install_code on the bridge during its Bridging phase, which
  // requires it to be a controller. We also keep the current dfx identity as
  // a co-controller so post-mortem inspection / cleanup remains possible
  // (the orchestrator never modifies bridge controllers itself, so this is
  // safe). Idempotent.
  if (WITH_BRIDGE && bridgeCanisterId) {
    const dfxPrincipal = dfxControllerPrincipal();
    execSync(
      `dfx canister ${dfxNetworkFlag()} update-settings ${bridgeCanisterId.toText()} --add-controller ${orchId.toText()}`,
      { stdio: "inherit" },
    );
    log(
      `bridge controllers now include orchestrator ${orchId.toText()} and dfx identity ${dfxPrincipal.toText()}`,
    );
  }

  writeFileSync(
    "out/orchestrator_deploy.json",
    JSON.stringify(
      {
        orchestrator_canister_id: orchId.toText(),
        source_canister_id: sourceCanisterId.toText(),
        new_minting_account: BLACKHOLE,
        new_minting_is_blackhole: !process.env.NEW_MINTING_ACCOUNT,
        token_symbol: srcSymbol,
        token_name: srcName,
        transfer_fee: srcFee.toString(),
        decimals: srcDecimals,
        logo_forwarded: logoFound,
        checkpoint_armed: armCheckpoint,
        expected_total_supply: expectedSupply.toString(),
        page_size: PAGE_SIZE,
        init_args_bytes: encoded.byteLength,
        bridge: WITH_BRIDGE
          ? {
              bridge_canister_id: bridgeCanisterId.toText(),
              bridge_wasm_path: BRIDGE_WASM_PATH,
              bridge_wasm_bytes: bridgeWasmBytes.byteLength,
            }
          : null,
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
