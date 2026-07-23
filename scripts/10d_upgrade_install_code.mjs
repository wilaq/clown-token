#!/usr/bin/env node
// Upgrade the source ledger IN PLACE via the management canister's install_code
// (mode = upgrade). This mirrors how mainnet performs the upgrade — the SNS
// submits a raw install_code through governance — and it deliberately bypasses
// `dfx canister install`, whose Motoko stable-compatibility check validates
// against the dfx.json project source (the EOP migration-test-suite Token.mo)
// rather than the external classic --wasm we actually install. dfx therefore
// cannot drive a classic->classic upgrade from an external wasm; install_code can.
//
// classic->classic: same persistence format, so default upgrade behaviour
// (preserve stable memory, replace main memory) is exactly right.
//
// Reads (env):
//   UPGRADE_WASM   wasm to install            (default rehearsal/icrc1-endpoints.wasm)
//   UPGRADE_ARGS   hex-encoded TokenInitArgs  (default out/upgrade_args.hex, from 10c)
//   IDENTITY       dfx identity name          (default "default")
//   CANISTER_ID_ICRC1 / DFX_NETWORK / IC_HOST — see lib/agent.mjs; a mainnet
//   run is e.g.:
//     DFX_NETWORK=ic IDENTITY=launch CANISTER_ID_ICRC1=iwv6l-6iaaa-aaaal-ajjjq-cai \
//     UPGRADE_WASM=rehearsal/endpoints-src/clown-migration-endpoints.wasm \
//     UPGRADE_ARGS=rehearsal/endpoints-src/upgrade_args.hex node scripts/10d_upgrade_install_code.mjs
// Must run as a controller of the canister.

import { getManagementCanister } from "@dfinity/agent";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log } from "./lib/io.mjs";
import { readFileSync } from "node:fs";

async function main() {
  const wasmPath = process.env.UPGRADE_WASM || "rehearsal/icrc1-endpoints.wasm";
  const argsPath = process.env.UPGRADE_ARGS || "out/upgrade_args.hex";
  const id = loadDfxIdentity(process.env.IDENTITY || "default");
  const canisterId = dfxCanisterId("icrc1");
  const agent = await localAgent(id);
  const mgmt = getManagementCanister({ agent });

  const wasm = new Uint8Array(readFileSync(wasmPath));
  const arg = new Uint8Array(Buffer.from(readFileSync(argsPath, "utf8").trim(), "hex"));
  log(`install_code upgrade: canister=${canisterId.toText()} wasm=${wasmPath} (${wasm.length}B) ` +
      `arg=${arg.length}B controller=${id.getPrincipal().toText()}`);

  await mgmt.install_code({
    mode: { upgrade: [] }, // opt none ⇒ default upgrade (keep stable memory)
    canister_id: canisterId,
    wasm_module: wasm,
    arg,
    sender_canister_version: [],
  });
  log("install_code upgrade returned OK");
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
