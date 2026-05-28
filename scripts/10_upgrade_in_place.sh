#!/usr/bin/env bash
# Rehearsal step C: in-place --mode upgrade of the ORIGINAL ledger to the
# migration-endpoints build — BOTH classic persistence (moc 0.10, base 0.9.8).
# This is a same-format classic->classic upgrade (no irreversible EOP
# transition, no consent flag): the lowest-risk way to add set_readonly /
# list_balances / the read-only gate. THE HARD GATE: state must be preserved.
#
# (EOP is not needed — the Motoko ledger is discarded right after the snapshot
# when step D reinstalls the canister as the rust ICRC-3 ledger. The classic->EOP
# path was separately proven to work but is unnecessary here.)
#
#   1. snapshot every holder's balance + supply BEFORE the upgrade
#   2. use the pre-built rehearsal/icrc1-endpoints.wasm (scripts/08 @ migration-endpoints)
#   3. dfx canister install --mode upgrade, passing migration_controller = orch id
#   4. (verification is scripts/10b_verify_upgrade.mjs)
#
# Run after scripts/09_seed_original.sh on the same replica session.

set -euo pipefail
cd "$(dirname "$0")/.."
export DFX_WARNING="${DFX_WARNING:--version_check}"

mkdir -p out rehearsal

# Defaults match the original init (scripts/09a); only migration_controller
# actually matters on upgrade (the rest is decoded-then-discarded). Defined here
# so the script is `set -u`-safe and overridable from the environment.
FEE="${FEE:-50000}"
MAX_SUPPLY="${MAX_SUPPLY:-1000000000000000000}"
MIN_BURN="${MIN_BURN:-10000}"

SRC_ID=$(dfx canister id icrc1)
ORCH_ID=$(dfx canister id migration_orchestrator)

# 1) Pre-upgrade authoritative balance snapshot (every principal we touched).
echo "[10] snapshotting pre-upgrade balances"
node scripts/10a_snapshot_pre_upgrade.mjs

# 2) Use the pre-built classic endpoints wasm (scripts/08 @ migration-endpoints,
# moc 0.10). Same persistence format as the original ⇒ classic->classic upgrade.
UPGRADE_WASM="${UPGRADE_WASM:-rehearsal/icrc1-endpoints.wasm}"
if [[ ! -f "$UPGRADE_WASM" ]]; then
  echo "[10] ERROR: $UPGRADE_WASM missing — run: BUILD_BRANCH=migration-endpoints \\" >&2
  echo "       BUILD_WORKTREE=rehearsal/endpoints-src BUILD_OUT=$UPGRADE_WASM bash scripts/08_build_original.sh" >&2
  exit 1
fi
echo "[10] upgrade target: $UPGRADE_WASM ($(du -h "$UPGRADE_WASM" | cut -f1))"

# 3) Upgrade in place. The new TokenInitArgs has migration_controller; the
# postupgrade hook copies it into the top-level _migration_controller stable var.
# Binary-encode the args against the explicit IDL type (10c) and install with
# --argument-type raw. Passing candid TEXT via --argument-file makes dfx encode
# the integer literals as `int`, which the wasm's `nat` fields reject
# ("unexpected IDL type when parsing Nat") — see scripts/10c_encode_upgrade_args.mjs.
# Audit exporters: two principals authorized to call list_balances /
# count_balances on the upgraded ledger so they can cross-check before the
# DAO hands control to the orchestrator. Defaults to alice + bob (existing
# rehearsal identities); override with MIGRATION_EXPORTERS=p1,p2,... .
AUDIT_A=$(dfx --identity alice identity get-principal)
AUDIT_B=$(dfx --identity bob identity get-principal)
MIGRATION_EXPORTERS="${MIGRATION_EXPORTERS:-$AUDIT_A,$AUDIT_B}"

echo "[10] encoding upgrade args (binary, migration_controller=$ORCH_ID, exporters=2)"
ORCH_ID="$ORCH_ID" FEE="$FEE" MAX_SUPPLY="$MAX_SUPPLY" MIN_BURN="$MIN_BURN" \
  MIGRATION_EXPORTERS="$MIGRATION_EXPORTERS" \
  node scripts/10c_encode_upgrade_args.mjs

# Upgrade via the management canister's install_code (scripts/10d), NOT
# `dfx canister install`: dfx's Motoko stable-compat check validates against the
# dfx.json project source (the EOP Token.mo), not the external classic wasm we
# install, so it cannot drive this upgrade. install_code also mirrors how the
# SNS upgrades on mainnet.
echo "[10] upgrading icrc1 in place (classic -> classic via install_code), migration_controller=$ORCH_ID"
if UPGRADE_WASM="$UPGRADE_WASM" node scripts/10d_upgrade_install_code.mjs 2>out/upgrade_stderr.txt; then
  echo "[10] upgrade call returned OK"
  echo "ok" > out/upgrade_call_result.txt
else
  echo "[10] UPGRADE CALL FAILED — see out/upgrade_stderr.txt" >&2
  cat out/upgrade_stderr.txt >&2
  echo "failed" > out/upgrade_call_result.txt
  # don't exit yet; 10b will record state_preserved=false and the rehearsal stops at the gate.
fi
