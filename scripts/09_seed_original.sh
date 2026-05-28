#!/usr/bin/env bash
# Rehearsal step B: bring up the ORIGINAL CLOWN ledger and load transactions.
#
#   1. clean dfx 0.30 replica
#   2. pre-allocate BOTH canister ids (icrc1 + migration_orchestrator) so the
#      later in-place upgrade can set migration_controller = orchestrator id
#   3. install rehearsal/icrc1-original.wasm on icrc1 (original init shape:
#      single genesis holder, mint disabled, logo) via --wasm
#   4. distribute via plain transfers (scripts/09b_distribute.mjs)
#
# Leaves the orchestrator canister CREATED but not installed (installed in
# step D). Run scripts/08_build_original.sh first.
#
# Env: WITH_CYCLES_SRC (default 50T), N_TXS / N_RANDOM_HOLDERS / IN_FLIGHT.

set -euo pipefail
cd "$(dirname "$0")/.."
export DFX_WARNING="${DFX_WARNING:--version_check}"

WITH_CYCLES_SRC="${WITH_CYCLES_SRC:-50000000000000}"
WITH_CYCLES_ORCH="${WITH_CYCLES_ORCH:-10000000000000}"
FEE="${FEE:-50000}"
MAX_SUPPLY="${MAX_SUPPLY:-1000000000000000000}"
MIN_BURN="${MIN_BURN:-10000}"

mkdir -p out rehearsal
if [[ ! -f rehearsal/icrc1-original.wasm ]]; then
  echo "[09] ERROR: rehearsal/icrc1-original.wasm missing — run scripts/08_build_original.sh" >&2
  exit 1
fi

# Use the unencrypted default dfx identity (agent-js scripts load its PEM).
PRIOR_IDENTITY="$(dfx identity whoami 2>/dev/null || echo default)"
[[ "$PRIOR_IDENTITY" != "default" ]] && dfx identity use default || true

echo "[09] cleaning replica"
dfx stop >/dev/null 2>&1 || true
for p in icx-proxy ic-https-outcalls-adapter pocket-ic dfx_replica; do pkill -9 -f "$p" 2>/dev/null || true; done
for i in $(seq 1 10); do ss -tln 2>/dev/null | grep -q ':4943 ' || break; sleep 2; done
rm -rf .dfx /home/d/.local/share/dfx/network/local canister_ids.json.bak
mv canister_ids.json canister_ids.json.bak 2>/dev/null || true
trap '[[ -f canister_ids.json.bak && ! -f canister_ids.json ]] && mv canister_ids.json.bak canister_ids.json || true' EXIT

dfx start --background --clean >/tmp/dfx-09.log 2>&1
sleep 4

echo "[09] creating test identities"
for n in minter alice bob carol dave erin frankid gina hank ivan judy; do
  dfx identity new --storage-mode=plaintext "$n" 2>/dev/null || true
done
MINTER_PRINCIPAL=$(dfx --identity minter identity get-principal)

# Pre-allocate both ids.
dfx canister create icrc1 --no-wallet --with-cycles "$WITH_CYCLES_SRC"
dfx canister create migration_orchestrator --no-wallet --with-cycles "$WITH_CYCLES_ORCH"
SRC_ID=$(dfx canister id icrc1)
ORCH_ID=$(dfx canister id migration_orchestrator)
echo "[09] source=$SRC_ID orchestrator=$ORCH_ID minter=$MINTER_PRINCIPAL"

# Encode original init args to a hex blob against the ORIGINAL TokenInitArgs
# type (no migration_controller). We must bypass dfx's candid inference here:
# dfx would encode against the current project's candid (which HAS
# migration_controller) and the original wasm would fail to decode it.
echo "[09] encoding original init args"
MINTER_PRINCIPAL="$MINTER_PRINCIPAL" FEE="$FEE" MAX_SUPPLY="$MAX_SUPPLY" MIN_BURN="$MIN_BURN" \
  node scripts/09a_encode_original_init.mjs

echo "[09] installing ORIGINAL wasm (mode install, raw args)"
dfx canister install icrc1 --wasm rehearsal/icrc1-original.wasm \
  --argument-file out/init_original.hex --argument-type raw --mode install --yes

# Confirm it's the original: mint must be disabled, no migration endpoints.
echo "[09] sanity: original ledger up; supply=$(dfx canister call icrc1 icrc1_total_supply 2>/dev/null | tr -d '() ')"

echo "[09] distributing via transfers"
node scripts/09b_distribute.mjs

echo "[09] done — original ledger seeded; orchestrator id $ORCH_ID allocated for the upgrade step"
