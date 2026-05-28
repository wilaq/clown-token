#!/usr/bin/env node
// Drive the migration orchestrator end-to-end.
//
// Prerequisites:
//   - Local replica running
//   - icrc1 canister deployed (with migration_controller = orchestrator's principal)
//   - migration_orchestrator canister deployed (via 02b_deploy_orchestrator.sh)
//   - vendor/icrc1-ledger-official.wasm.gz fetched (script 00)
//
// Inputs (env):
//   PROGRESS_EVERY  default 2 (poll get_status every N seconds)
//
// Output:
//   out/orchestrated_status.json     final status returned by the canister
//   stdout: phase transitions; exit 0 on Done, non-zero on Failed

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log } from "./lib/io.mjs";
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

function activeDfxIdentity() {
  return execSync("dfx identity whoami", { encoding: "utf8" }).trim();
}

const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS || "2000", 10);

// Orchestrator candid surface (subset).
const orchestratorIdl = ({ IDL }) => {
  const Phase = IDL.Variant({
    Idle: IDL.Null,
    SettingReadonly: IDL.Null,
    Snapshotting: IDL.Record({ offset: IDL.Nat64, rows_so_far: IDL.Nat64 }),
    Installing: IDL.Null,
    Verifying: IDL.Record({ sampled: IDL.Nat64, mismatches: IDL.Nat64 }),
    Done: IDL.Record({
      snapshot_supply: IDL.Nat,
      new_supply: IDL.Nat,
      holders: IDL.Nat64,
    }),
    Failed: IDL.Record({ stage: IDL.Text, error: IDL.Text }),
  });
  const Status = IDL.Record({
    phase: Phase,
    source_canister_id: IDL.Principal,
    holders_snapshotted: IDL.Nat64,
    last_log: IDL.Text,
  });
  return IDL.Service({
    get_status: IDL.Func([], [Status], ["query"]),
    execute_all: IDL.Func([], [IDL.Variant({ Ok: Status, Err: IDL.Text })], []),
    abort_and_restore_source: IDL.Func([], [IDL.Variant({ Ok: IDL.Null, Err: IDL.Text })], []),
  });
};

async function main() {
  // Use the currently-active dfx identity — same principal that ran
  // `dfx canister create migration_orchestrator`, i.e. the one in the
  // orchestrator's controllers list.
  const identityName = activeDfxIdentity();
  log(`using dfx identity: ${identityName}`);
  const identity = loadDfxIdentity(identityName);
  const orchestratorId = dfxCanisterId("migration_orchestrator", "local");
  const agent = await localAgent(identity);
  const orch = Actor.createActor(orchestratorIdl, { agent, canisterId: orchestratorId });

  log(`orchestrator canister: ${orchestratorId.toText()}`);

  // Print the starting status.
  let status = await orch.get_status();
  log(`start: phase=${phaseTag(status.phase)} holders=${status.holders_snapshotted}`);

  // Fire execute_all asynchronously (it can take a while; we'll poll status meanwhile).
  const execPromise = orch.execute_all();

  // Poll status every POLL_INTERVAL_MS until execute_all resolves.
  let polling = true;
  const poll = (async () => {
    while (polling) {
      try {
        const s = await orch.get_status();
        log(`phase=${phaseTag(s.phase)} holders=${s.holders_snapshotted} last="${s.last_log}"`);
      } catch (e) {
        log(`(poll err: ${e?.message || e})`);
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
  })();

  let result;
  try {
    result = await execPromise;
  } finally {
    polling = false;
    await poll;
  }

  status = await orch.get_status();
  writeFileSync("out/orchestrated_status.json", stringify(status));
  log(`-> out/orchestrated_status.json`);

  if ("Err" in result) {
    log(`FAIL: ${result.Err}`);
    process.exit(1);
  }

  const phase = status.phase;
  if (!("Done" in phase)) {
    log(`unexpected terminal phase: ${phaseTag(phase)}`);
    process.exit(2);
  }
  const done = phase.Done;
  log(`[orchestrator] PASS holders=${done.holders} snapshot_supply=${done.snapshot_supply} new_supply=${done.new_supply}`);
}

function phaseTag(phase) {
  for (const k of Object.keys(phase)) {
    if (phase[k] !== null && typeof phase[k] === "object" && !Array.isArray(phase[k])) {
      const inner = phase[k];
      const summary = Object.entries(inner)
        .map(([kk, vv]) => `${kk}=${String(vv)}`)
        .join(",");
      return `${k}{${summary}}`;
    }
    return k;
  }
  return "?";
}

function stringify(v) {
  return JSON.stringify(
    v,
    (_k, val) => (typeof val === "bigint" ? val.toString() : val),
    2,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
