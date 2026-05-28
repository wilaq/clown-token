#!/usr/bin/env bash
# Demo: the modernized CLOWN Motoko ledger, deployed locally and FILLED WITH THE
# REAL MAINNET DATA (logo + config read off iwv6l-6iaaa-aaaal-ajjjq-cai), serving
# every custom query the rust ICRC ledger lacks.
#
# This is the "Motoko-target" half of the custom-query parity deliverable: it
# proves a working canister with get_total_tx / min_burn_amount / get_archive /
# get_transaction + set_* admin + the logo, returning real values — something the
# stock dfinity rust ledger cannot do without a forked rebuild in their monorepo.
# (See RUST_CUSTOM_QUERIES_PATCH.md for the rust-side patch.)
#
# Reuses whatever local replica is up; reinstalls the `icrc1` canister in place.

set -euo pipefail
cd "$(dirname "$0")/.."
export DFX_WARNING="${DFX_WARNING:--version_check}"

CID=iwv6l-6iaaa-aaaal-ajjjq-cai  # mainnet (source of the real values, for reference)
mkdir -p out

# Replica must be up with the icrc1 canister allocated (e.g. after a rehearsal,
# or `dfx start` + `dfx canister create icrc1`).
if ! ss -tln 2>/dev/null | grep -q ':4943 '; then
  echo "[12] no local replica on :4943 — start one (dfx start --background) and create icrc1 first" >&2
  exit 1
fi
dfx identity use default >/dev/null 2>&1 || true
ICRC1=$(dfx canister id icrc1)
MINTER_PRINCIPAL=$(dfx --identity minter identity get-principal)
echo "[12] icrc1=$ICRC1  genesis(minter)=$MINTER_PRINCIPAL"

echo "[12] building modernized Motoko ledger"
dfx build icrc1 >/dev/null

echo "[12] encoding init args with REAL mainnet config (logo, fee, min_burn, supply, minting_account)"
MINTER_PRINCIPAL="$MINTER_PRINCIPAL" node scripts/12a_encode_demo_init.mjs

echo "[12] reinstalling icrc1 as the Motoko ledger (real data)"
dfx canister install icrc1 --mode reinstall \
  --wasm .dfx/local/canisters/icrc1/icrc1.wasm \
  --argument-file out/demo_init.hex --argument-type raw --yes

# Generate a few real transfers so the dynamic queries (get_total_tx /
# get_transaction) return live data. Genesis (minter) funds alice + bob.
echo "[12] generating a few transfers (so get_total_tx / get_transaction are live)"
for who in alice bob carol; do
  P=$(dfx --identity "$who" identity get-principal)
  dfx --identity minter canister call icrc1 icrc1_transfer \
    "(record { to = record { owner = principal \"$P\"; subaccount = null }; amount = 100_000_000_000 : nat; fee = opt (50_000 : nat); memo = null; from_subaccount = null; created_at_time = null })" \
    >/dev/null && echo "   minter -> $who ok"
done

echo
echo "==================== CUSTOM QUERIES (local Motoko ledger, real data) ===================="
printf '%-26s ' "icrc1_name:";            dfx canister call icrc1 icrc1_name 2>&1
printf '%-26s ' "icrc1_symbol:";          dfx canister call icrc1 icrc1_symbol 2>&1
printf '%-26s ' "icrc1_decimals:";        dfx canister call icrc1 icrc1_decimals 2>&1
printf '%-26s ' "icrc1_fee:";             dfx canister call icrc1 icrc1_fee 2>&1
printf '%-26s ' "icrc1_total_supply:";    dfx canister call icrc1 icrc1_total_supply 2>&1
printf '%-26s ' "min_burn_amount:";       dfx canister call icrc1 min_burn_amount 2>&1
printf '%-26s ' "get_total_tx:";          dfx canister call icrc1 get_total_tx 2>&1
printf '%-26s ' "get_archive_stored_txs:";dfx canister call icrc1 get_archive_stored_txs 2>&1
printf '%-26s ' "get_archive:";           dfx canister call icrc1 get_archive 2>&1
printf '%-26s ' "get_transaction(0):";    dfx canister call icrc1 get_transaction '(0 : nat)' 2>&1 | tr -d '\n' | cut -c1-160; echo
printf '%-26s ' "icrc1:logo present:";    dfx canister call icrc1 icrc1_metadata 2>&1 | grep -q "icrc1:logo" && echo "yes ($(dfx canister call icrc1 icrc1_metadata 2>&1 | grep -o 'data:image/[a-z]*' | head -1))" || echo "NO"
echo "========================================================================================="
echo "[12] done — same canister id ($ICRC1) now serves all CLOWN custom queries with real values."
