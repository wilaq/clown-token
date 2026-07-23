#!/usr/bin/env bash
# Synthetic-history rehearsal for the block-index-continuity migration path.
# Stands up:
#   - mock_tgok4_archive  (2 500 synthetic txs at indices [0, 2 499])
#   - mock_source_clown   (500-tx live buffer at [2 500, 2 999] + ~60 holders)
#   - clown_archive_bridge (built fresh)
#   - migration_orchestrator (rebuilt fresh)
#   - the patched rust icrc1-ledger
#
# Drives the orchestrator through Bridging → Snapshotting → Installing →
# Importing → Finalizing → Verifying → Done, with trigger_threshold = 50
# so the rust ledger auto-spawns its own archive node mid-rehearsal. The
# verification step then exercises the three-tier walk
# (bridge tier + rust archive tier + local tier in one icrc3_get_blocks
# response).
#
# Env knobs (defaults match the approved plan):
#   ARCHIVED_TXS = 2500     # txs in the mock tgok4 archive (K)
#   BUFFERED_TXS = 500      # txs baked into the bridge as unarchived buffer
#   HOLDERS      = 60       # post-import holders (rust mints into local log)
#   TRIGGER_THRESHOLD = 50  # rust ledger archive spawn threshold

set -euo pipefail
cd "$(dirname "$0")/.."
export DFX_WARNING="${DFX_WARNING:--version_check}"

export ARCHIVED_TXS="${ARCHIVED_TXS:-4501}"
export BUFFERED_TXS="${BUFFERED_TXS:-500}"
export HOLDERS="${HOLDERS:-60}"
export TRIGGER_THRESHOLD="${TRIGGER_THRESHOLD:-50}"
# Truthful-mainnet archive layout: position-indexed with this offset; global
# txs [0, POSITION_OFFSET) exist nowhere (the measured mainnet hole).
export POSITION_OFFSET="${POSITION_OFFSET:-2001}"

MOC=/home/d/.cache/dfinity/versions/0.30.2/moc
mkdir -p .out vendor out

echo "==================== STEP 0: build / refresh wasms ============================"
echo "  -> mock_tgok4_archive.wasm"
$MOC $(mops sources) -c canisters/mock_tgok4_archive/MockTgok4.mo -o .out/mock_tgok4.wasm
gzip -kf .out/mock_tgok4.wasm
echo "  -> mock_source_clown.wasm"
$MOC $(mops sources) -c canisters/mock_source_clown/MockSource.mo -o .out/mock_source.wasm
gzip -kf .out/mock_source.wasm
echo "  -> clown_archive_bridge.wasm"
$MOC $(mops sources) -c canisters/clown_archive_bridge/Bridge.mo -o .out/bridge.wasm
gzip -kf .out/bridge.wasm
cp .out/bridge.wasm.gz vendor/clown_archive_bridge.wasm.gz
echo "  -> migration_orchestrator.wasm (cargo)"
(
  cd canisters/migration_orchestrator
  cargo build --release --target wasm32-unknown-unknown 2>&1 | tail -5
)
WASM=canisters/migration_orchestrator/target/wasm32-unknown-unknown/release/migration_orchestrator.wasm
ic-wasm "$WASM" -o vendor/migration_orchestrator.wasm shrink
ic-wasm vendor/migration_orchestrator.wasm -o vendor/migration_orchestrator.wasm \
  metadata candid:service -v public -f canisters/migration_orchestrator/migration_orchestrator.did
gzip -9f vendor/migration_orchestrator.wasm
echo "  vendor/migration_orchestrator.wasm.gz  $(sha256sum vendor/migration_orchestrator.wasm.gz | cut -d' ' -f1)"
echo "  vendor/clown_archive_bridge.wasm.gz    $(sha256sum vendor/clown_archive_bridge.wasm.gz | cut -d' ' -f1)"
echo "  vendor/icrc1-ledger-clown.wasm.gz      $(sha256sum vendor/icrc1-ledger-clown.wasm.gz | cut -d' ' -f1)"

echo "==================== STEP 1: ensure local replica is up ======================"
# We don't clean — preserve existing identities + canister ids if the user
# has them. If the replica is dead, restart it.
if ! dfx ping >/dev/null 2>&1; then
  echo "[rehearsal] local replica not running; starting"
  dfx start --background 2>&1 | tail -3
  sleep 5
fi
dfx identity new minter --storage-mode plaintext 2>/dev/null || true
dfx identity new alice  --storage-mode plaintext 2>/dev/null || true
dfx identity use default

echo "==================== STEP 2: install both mock canisters ====================="
node scripts/15a_install_mocks.mjs

echo "==================== STEP 3: deploy orchestrator with bridge wired ==========="
# 02b will:
#   - dfx canister create clown_archive_bridge
#   - update-settings to add the orchestrator as a controller of the bridge
#   - install_code on migration_orchestrator with bridge_wasm + bridge_id wired
# We point the source at the mock instead of the real icrc1 canister.
# ARCHIVE_CYCLES must be >= 4.5 T or the rust ledger refuses to spawn its
# own archive node (constraint in rs/ledger_suite/common/ledger_canister_core/
# src/archive.rs:389 — MIN_CYCLES_FOR_ARCHIVE_CREATION).
WITH_BRIDGE=1 SOURCE_CANISTER_NAME=mock_source_clown \
  TRIGGER_THRESHOLD="${TRIGGER_THRESHOLD}" \
  ARCHIVE_CYCLES="${ARCHIVE_CYCLES:-5000000000000}" \
  TOKEN_SYMBOL=CLOWN TOKEN_NAME="Insane Clown Protocol" \
  ARM_CHECKPOINT=1 \
  node scripts/02b_deploy_orchestrator.mjs

echo "==================== STEP 4: hand source control to orchestrator ============="
ORCH_ID=$(dfx canister id migration_orchestrator)
echo "[rehearsal] adding $ORCH_ID as controller of mock_source_clown"
dfx canister update-settings mock_source_clown --add-controller "$ORCH_ID"

echo "==================== STEP 5: drive the migration ============================="
node scripts/07_execute_migration.mjs

echo "==================== STEP 6: verify post-migration ==========================="
# For the synthetic profile we don't have a per-holder pre-snapshot from a
# real migration-endpoints `list_balances` run, so 15b re-emits one from the
# holder list 15a baked into mock_source_clown's init args. 11_verify reads
# that and compares each holder against the rust ledger's icrc1_balance_of,
# then runs the ICRC-3 three-tier walk.
node scripts/15b_emit_pre_snapshot.mjs
# REHEARSAL=1 enables the mutating checks (simulated unpause, real transfer,
# icrc2 smoke) — required here: the post-unpause transfer is what triggers
# the rust ledger's archive auto-spawn that the three-tier walk asserts.
REHEARSAL=1 SOURCE_CANISTER_NAME=mock_source_clown node scripts/11_verify_post_migration.mjs

echo ""
echo "==================== SYNTHETIC REHEARSAL COMPLETE ============================"
echo "out/synthetic_rehearsal.json       — mock canister ids + chain layout"
echo "out/orchestrated_status.json       — orchestrator final state"
echo "out/post_migration_report.json     — per-holder + ICRC-3 three-tier walk"
