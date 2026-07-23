#!/usr/bin/env bash
# Full production rehearsal, end to end:
#   A)  build the ORIGINAL main-branch wasm           (moc 0.10, classic)
#   A2) build the migration-endpoints wasm            (moc 0.10, classic)
#   B)  deploy the original + load transactions (genesis distributes via transfers)
#   C)  in-place classic->classic --mode upgrade to the endpoints build — HARD GATE
#   D)  orchestrated migration to the rust ICRC-3 ledger + full verify
#
# The upgrade is classic->classic (same persistence format) because EOP is not
# needed: the Motoko ledger is discarded the moment step D reinstalls the
# canister as the rust ledger. Stops at the step C gate if the upgrade doesn't
# preserve state.
#
# Env passthrough: WITH_CYCLES_SRC, N_TXS, N_RANDOM_HOLDERS, IN_FLIGHT.

set -euo pipefail
cd "$(dirname "$0")/.."
export DFX_WARNING="${DFX_WARNING:--version_check}"

echo "==================== STEP A: build original wasm (moc 0.10) ========="
bash scripts/08_build_original.sh

echo "============ STEP A2: build migration-endpoints wasm (moc 0.10) ====="
BUILD_BRANCH=migration-endpoints BUILD_WORKTREE=rehearsal/endpoints-src \
  BUILD_OUT=rehearsal/icrc1-endpoints.wasm bash scripts/08_build_original.sh

echo "==================== STEP B: seed original + load txs ==============="
# 08 leaves the toolchain on 0.16.1's forwarding; ensure the default modern dfx
# is active for the replica that runs both wasms.
ln -sf /home/d/.local/share/dfx/versions/0.30.2/dfx /home/d/.local/share/dfx/bin/dfx
# N_TXS default 1900: stays UNDER the 2000-tx auto-archive threshold — the
# ORIGINAL wasm's archive-creation constant (200 B cycles) predates the 500 B
# canister-creation fee, so crossing it under the original wasm always fails
# on modern replicas. 10b crosses the threshold AFTER the upgrade instead
# (endpoints wasm, bumped constant), then exercises the flush happy path.
export N_TXS="${N_TXS:-1900}"
bash scripts/09_seed_original.sh

echo "==================== STEP C: classic->classic upgrade (HARD GATE) ==="
bash scripts/10_upgrade_in_place.sh
if ! node scripts/10b_verify_upgrade.mjs; then
  echo ""
  echo "!!! REHEARSAL STOPPED AT THE UPGRADE GATE !!!"
  echo "The classic->classic in-place upgrade did not preserve state."
  echo "See out/upgrade_report.json. This is the must-fix gate — resolve before"
  echo "proceeding. Migration NOT attempted."
  exit 1
fi
echo "[rehearsal] upgrade gate PASSED — state preserved across classic->classic"
# 10b crossed the auto-archive threshold (post-upgrade transfers) and froze +
# flushed the ledger; re-snapshot so step D's verifier compares against the
# authoritative FROZEN balances, not the pre-crossing ones.
node scripts/10a_snapshot_pre_upgrade.mjs

echo "============= STEP C2: independent audit exports (cross-check) ======="
# Two audit identities (set as exporters by 10c) each pull a paginated balance
# export and write out/audit_export_<id>.json; 13b confirms they agree (same
# rows, sum, sha256). Mirrors the mainnet runbook step 3: independent parties
# verify the export mechanism BEFORE the DAO hands control to the orchestrator.
AUDIT_IDENTITY=alice node scripts/13a_export_balances.mjs
AUDIT_IDENTITY=bob   node scripts/13a_export_balances.mjs
node scripts/13b_cross_check_exports.mjs

echo "==================== STEP D: orchestrated migration to rust ========="
ORCH_ID=$(dfx canister id migration_orchestrator)
# Add the orchestrator as a controller of the (now-upgraded) source ledger.
echo "[rehearsal] adding $ORCH_ID as controller of icrc1"
dfx canister update-settings icrc1 --add-controller "$ORCH_ID"
# Install the orchestrator wasm + init (reads source params/logo, blackhole
# minter, arms the checkpoint on the post-traffic supply).
ARM_CHECKPOINT=1 node scripts/02b_deploy_orchestrator.mjs
# Drive the migration.
node scripts/07_execute_migration.mjs
# Full off-chain verification over every holder.
REHEARSAL=1 node scripts/11_verify_post_migration.mjs

echo ""
echo "==================== REHEARSAL COMPLETE ============================="
echo "out/upgrade_report.json       — classic->classic upgrade gate"
echo "out/orchestrated_status.json  — orchestrator final state"
echo "out/post_migration_report.json — full per-holder verification"
