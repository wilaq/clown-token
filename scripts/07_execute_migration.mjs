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
// How many consecutive retryable errors before giving up. Transient
// inter-canister failures are expected on mainnet; the orchestrator keeps its
// phase on those, so re-invoking resumes exactly where it left off.
const MAX_RETRIES = parseInt(process.env.MAX_RETRIES || "20", 10);
const RETRY_DELAY_MS = parseInt(process.env.RETRY_DELAY_MS || "3000", 10);

// Orchestrator candid surface (subset). Phase MUST list every variant the
// canister can return — a missing one makes candid decode throw and blinds
// the operator during exactly the phases that take longest.
const orchestratorIdl = ({ IDL }) => {
  const Phase = IDL.Variant({
    Idle: IDL.Null,
    SettingReadonly: IDL.Null,
    Bridging: IDL.Record({ fetched: IDL.Nat64 }),
    BridgePulling: IDL.Record({ pulled: IDL.Nat64 }),
    Snapshotting: IDL.Record({ offset: IDL.Nat64, rows_so_far: IDL.Nat64 }),
    Installing: IDL.Null,
    Importing: IDL.Record({ batch_offset: IDL.Nat64, imported_so_far: IDL.Nat }),
    Finalizing: IDL.Null,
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
    execute_phase: IDL.Func([], [IDL.Variant({ Ok: Phase, Err: IDL.Text })], []),
    execute_all: IDL.Func([], [IDL.Variant({ Ok: Status, Err: IDL.Text })], []),
    reset_failed: IDL.Func([], [IDL.Variant({ Ok: Phase, Err: IDL.Text })], []),
    force_unlock: IDL.Func([], [IDL.Variant({ Ok: IDL.Null, Err: IDL.Text })], []),
    abort_and_restore_source: IDL.Func([], [IDL.Variant({ Ok: IDL.Null, Err: IDL.Text })], []),
  });
};

async function main() {
  // Use the currently-active dfx identity — same principal that ran
  // `dfx canister create migration_orchestrator`, i.e. the one in the
  // orchestrator's controllers list.
  const identityName = process.env.IDENTITY || activeDfxIdentity();
  log(`using dfx identity: ${identityName}`);
  const identity = loadDfxIdentity(identityName);
  const orchestratorId = dfxCanisterId("migration_orchestrator");
  const agent = await localAgent(identity);
  const orch = Actor.createActor(orchestratorIdl, { agent, canisterId: orchestratorId });

  log(`orchestrator canister: ${orchestratorId.toText()}`);

  // Print the starting status.
  let status = await orch.get_status();
  log(`start: phase=${phaseTag(status.phase)} holders=${status.holders_snapshotted}`);

  // Drive execute_phase in a loop — one bounded, idempotent step per ingress
  // call — instead of one giant execute_all ingress whose client-side polling
  // window can expire while the canister keeps running. Retryable errors
  // (transport failures; the orchestrator preserves its phase on those) are
  // retried with a delay, up to MAX_RETRIES consecutive times.
  let retries = 0;
  while (true) {
    let result;
    try {
      result = await orch.execute_phase();
    } catch (e) {
      retries++;
      log(`execute_phase threw (${retries}/${MAX_RETRIES}): ${e?.message || e}`);
      if (retries >= MAX_RETRIES) break;
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      continue;
    }
    if ("Err" in result) {
      const msg = result.Err;
      if (msg.includes("(retryable)") || msg.includes("already in flight")) {
        retries++;
        log(`retryable (${retries}/${MAX_RETRIES}): ${msg}`);
        if (retries >= MAX_RETRIES) break;
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        continue;
      }
      log(`FAIL: ${msg}`);
      status = await orch.get_status();
      writeFileSync("out/orchestrated_status.json", stringify(status));
      process.exit(1);
    }
    retries = 0;
    const phase = result.Ok;
    log(`phase=${phaseTag(phase)}`);
    if ("Done" in phase || "Failed" in phase) break;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }

  status = await orch.get_status();
  writeFileSync("out/orchestrated_status.json", stringify(status));
  log(`-> out/orchestrated_status.json`);

  const phase = status.phase;
  if ("Failed" in phase) {
    log(`FAIL @ ${phase.Failed.stage}: ${phase.Failed.error}`);
    log(`(after fixing the cause: reset_failed() on the orchestrator resumes the phase)`);
    process.exit(1);
  }
  if (!("Done" in phase)) {
    log(`unexpected terminal phase: ${phaseTag(phase)} (retries exhausted?)`);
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
