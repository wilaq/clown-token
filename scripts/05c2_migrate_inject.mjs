#!/usr/bin/env node
// Path C: deploy the patched rust ledger with `import_mode = true`, then paginate
// historical blocks through `import_blocks`, then call `finalize_import`.
//
// Requires:
//   - vendor/icrc1-ledger-patched.wasm.gz (build via scripts/05c1_build_patched.sh)
//   - vendor/ledger-patched.did
//   - out/snapshot.ndjson (from scripts/04_snapshot_txs.mjs)
//
// This is the orchestration shell. Until the rust patch is authored, calling
// `import_blocks` will fail and the script bails cleanly so the user can fall
// back to Path A.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { readNdjson, log, loadJson } from "./lib/io.mjs";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const CHUNK = parseInt(process.env.CHUNK || "1000", 10);
const FEE = process.env.FEE || "50000";

async function main() {
  const wasm = "vendor/icrc1-ledger-patched.wasm.gz";
  const did = "vendor/ledger-patched.did";
  if (!existsSync(wasm) || !existsSync(did)) {
    log(`ERROR: missing ${wasm} or ${did}.`);
    log(`Build them via scripts/05c1_build_patched.sh after authoring the rust patch (see patches/BUILD.md).`);
    log(`Path C is skipped. Path A (scripts/05a_migrate_balances.mjs) is the fallback.`);
    process.exit(2);
  }

  const minterIdentity = loadDfxIdentity("minter");
  const minterPrincipal = minterIdentity.getPrincipal();

  // 1) Build init args. initial_balances = empty (we'll inject everything via import_blocks).
  const initArgs = `(variant {
  Init = record {
    token_symbol = "CLOWN";
    token_name = "Insane Clown Protocol";
    decimals = opt (8 : nat8);
    transfer_fee = ${FEE} : nat;
    metadata = vec {};
    minting_account = record { owner = principal "${minterPrincipal.toText()}"; subaccount = null };
    initial_balances = vec {};
    archive_options = record {
        num_blocks_to_archive = 2000 : nat64;
        trigger_threshold = 2000 : nat64;
        max_message_size_bytes = opt (2_000_000 : nat64);
        cycles_for_archive_creation = opt (1_000_000_000_000 : nat64);
        node_max_memory_size_bytes = opt (3_221_225_472 : nat64);
        controller_id = principal "${minterPrincipal.toText()}";
        more_controller_ids = null;
    };
    feature_flags = opt record { icrc2 = true };
    fee_collector_account = null;
    max_memo_length = opt (256 : nat16);
    import_mode = opt true;
    import_controller = opt principal "${minterPrincipal.toText()}";
  }
})`;
  writeFileSync("out/init_icrc3_patched.txt", initArgs);

  // 2) Deploy.
  try { execSync(`dfx canister create icrc3-patched --no-wallet`, { stdio: "inherit" }); } catch {}
  execSync(
    `dfx canister install icrc3-patched --mode reinstall --argument-file out/init_icrc3_patched.txt --wasm ${wasm}`,
    { stdio: "inherit" },
  );

  // 3) Build a minimal patched IDL so we can call import_blocks / finalize_import.
  const patchedIdl = ({ IDL }) => {
    const Subaccount = IDL.Vec(IDL.Nat8);
    const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Subaccount) });
    const EncodedBlock = IDL.Vec(IDL.Nat8);
    const ImportResult = IDL.Variant({ Ok: IDL.Nat64, Err: IDL.Text });
    const FinalizeResult = IDL.Variant({ Ok: IDL.Null, Err: IDL.Text });
    return IDL.Service({
      import_blocks: IDL.Func([IDL.Vec(EncodedBlock)], [ImportResult], []),
      finalize_import: IDL.Func([], [FinalizeResult], []),
      icrc1_balance_of: IDL.Func([Account], [IDL.Nat], ["query"]),
      icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
    });
  };

  const canisterId = dfxCanisterId("icrc3-patched", "local");
  const agent = await localAgent(minterIdentity);
  const ledger = Actor.createActor(patchedIdl, { agent, canisterId });

  // 4) Stream the snapshot into import_blocks.
  // CBOR encoding of blocks must match the rust ledger's expected format. Until the
  // block_codec adapter is written, we emit a clear error explaining what's needed.
  const snapshot = readNdjson("out/snapshot.ndjson")
    .map((t) => ({ ...t, idx: parseInt(t.index, 10) }))
    .sort((a, b) => a.idx - b.idx);

  log(`prepared ${snapshot.length} txs to inject from snapshot`);

  let encodeBlock;
  try {
    ({ encodeBlock } = await import("./lib/block_codec.mjs"));
  } catch (e) {
    log(`ERROR: scripts/lib/block_codec.mjs is missing or doesn't export encodeBlock.`);
    log(`This adapter converts a Motoko T.Transaction into the rust ledger's EncodedBlock`);
    log(`(CBOR-encoded Block). See patches/BUILD.md for the block format. Path C is incomplete.`);
    process.exit(3);
  }

  let imported = 0;
  for (let i = 0; i < snapshot.length; i += CHUNK) {
    const slice = snapshot.slice(i, i + CHUNK);
    const encoded = slice.map(encodeBlock);
    const res = await ledger.import_blocks(encoded);
    if ("Err" in res) {
      log(`import_blocks failed at offset ${i}: ${res.Err}`);
      process.exit(4);
    }
    imported += slice.length;
    log(`imported ${imported}/${snapshot.length} (new chain length = ${res.Ok})`);
  }

  // 5) Finalize.
  const fin = await ledger.finalize_import();
  if ("Err" in fin) {
    log(`finalize_import failed: ${fin.Err}`);
    process.exit(5);
  }
  log(`finalize_import ok — ledger is live`);

  const supplyAfter = await ledger.icrc1_total_supply();
  writeFileSync("out/05c_summary.json", JSON.stringify({
    canister_id: canisterId.toText(),
    blocks_imported: imported,
    total_supply_after: supplyAfter.toString(),
  }, null, 2));
  log(`-> out/05c_summary.json`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
