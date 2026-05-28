#!/usr/bin/env bash
# Deploy CLOWN locally with low cycles to provoke the archive-spawn failure (drift).
#
# Side effects:
#   - applies patches/enable_mint_local_only.patch to Token.mo (revert before commit!)
#   - starts a clean local dfx replica
#   - creates 10 test identities (alice .. judy) + a 'minter' identity
#   - deploys the icrc1 canister with --with-cycles WITH_CYCLES
#   - if MIGRATION_CONTROLLER is set, writes it into the icrc1 init args and
#     adds that principal to the icrc1 canister's controllers list after deploy.
#
# Tunables via env:
#   WITH_CYCLES           default 300_000_000_000 (300B). Lower it if the spawn doesn't fail.
#   FEE                   default 50_000
#   MAX_SUPPLY            default 1_000_000_000_0000_0000  (1B at 8 decimals)
#   MIGRATION_CONTROLLER  optional principal text; gates the new migration endpoints

set -euo pipefail
cd "$(dirname "$0")/.."

# dfx.json pins 0.16.1; we use dfxvm to forward. Silence the cosmetic warning.
export DFX_WARNING="${DFX_WARNING:--version_check}"

WITH_CYCLES="${WITH_CYCLES:-300000000000}"
FEE="${FEE:-50000}"
MAX_SUPPLY="${MAX_SUPPLY:-1000000000000000000}"
MIN_BURN="${MIN_BURN:-10000}"

mkdir -p out

# 1) Apply mint-enable patch idempotently.
if grep -q "LOCAL-TEST-ONLY: mint is enabled" src/ICRC1/Canisters/Token.mo; then
  echo "[02] mint-enable patch already applied"
else
  echo "[02] applying patches/enable_mint_local_only.patch"
  patch -p1 < patches/enable_mint_local_only.patch
fi

# 2) Start a clean replica.
echo "[02] starting clean local replica"
dfx stop >/dev/null 2>&1 || true
rm -f canister_ids.json.bak
mv canister_ids.json canister_ids.json.bak 2>/dev/null || true
dfx start --background --clean >/tmp/dfx-02.log 2>&1
sleep 2

restore() {
  if [[ -f canister_ids.json.bak && ! -f canister_ids.json ]]; then
    mv canister_ids.json.bak canister_ids.json
  fi
}
trap restore EXIT

# 3) Create test identities (idempotent).
echo "[02] creating test identities"
for n in minter alice bob carol dave erin frankid gina hank ivan judy; do
  dfx identity new --storage-mode=plaintext "$n" 2>/dev/null || true
done

MINTER_PRINCIPAL=$(dfx --identity minter identity get-principal)
ALICE_PRINCIPAL=$(dfx --identity alice identity get-principal)
echo "[02] minter principal: $MINTER_PRINCIPAL"

# 4) Write init args.
if [[ -n "${MIGRATION_CONTROLLER:-}" ]]; then
  MIGRATION_FIELD="migration_controller = opt principal \"$MIGRATION_CONTROLLER\";"
  echo "[02] migration_controller = $MIGRATION_CONTROLLER"
else
  MIGRATION_FIELD="migration_controller = null;"
fi

cat > out/init_local.txt <<EOF
( record {
    name = "Insane Clown Protocol";
    symbol = "CLOWN";
    decimals = 8;
    fee = $FEE;
    max_supply = $MAX_SUPPLY;
    logo = "data:image/jpeg;base64,$(base64 -w 0 clown-logo.jpg)";
    initial_balances = vec {
        record {
            record {
                owner = principal "$MINTER_PRINCIPAL";
                subaccount = null;
            };
            $MAX_SUPPLY
        };
    };
    min_burn_amount = $MIN_BURN;
    minting_account = (
        opt record {
            owner = principal "$MINTER_PRINCIPAL";
            subaccount = null
        }
    );
    advanced_settings = null;
    $MIGRATION_FIELD
})
EOF

# 5) Create the canister with low cycles, build, deploy.
echo "[02] creating icrc1 canister with $WITH_CYCLES cycles"
dfx canister create icrc1 --with-cycles "$WITH_CYCLES" --no-wallet

echo "[02] building icrc1"
dfx build icrc1

echo "[02] installing wasm with deploy args"
dfx canister install icrc1 --argument-file out/init_local.txt --mode reinstall --yes

# 6) Snapshot the post-deploy state so the user can confirm we're in a good baseline.
CANISTER_ID=$(dfx canister id icrc1)
TOTAL_TX=$(dfx canister call icrc1 get_total_tx 2>/dev/null | tr -d '() ' || echo "?")
ARCHIVE_TX=$(dfx canister call icrc1 get_archive_stored_txs 2>/dev/null | tr -d '() ' || echo "?")
TOTAL_SUPPLY=$(dfx canister call icrc1 icrc1_total_supply 2>/dev/null | tr -d '() ' || echo "?")

cat > out/deploy_state.json <<EOF
{
  "canister_id": "$CANISTER_ID",
  "minter_principal": "$MINTER_PRINCIPAL",
  "with_cycles": $WITH_CYCLES,
  "fee": $FEE,
  "max_supply": "$MAX_SUPPLY",
  "total_tx": "$TOTAL_TX",
  "archive_stored_txs": "$ARCHIVE_TX",
  "total_supply": "$TOTAL_SUPPLY"
}
EOF

echo "[02] -> out/deploy_state.json"
echo "[02] canister id: $CANISTER_ID"
echo "[02] total_tx=$TOTAL_TX archive=$ARCHIVE_TX supply=$TOTAL_SUPPLY"

# 7) Optionally add the migration controller as a real canister controller, so
# it can call install_code on this canister during the migration. (Required
# for migration-test-orchestrated; harmless otherwise.)
if [[ -n "${MIGRATION_CONTROLLER:-}" ]]; then
  echo "[02] adding $MIGRATION_CONTROLLER as a controller of icrc1"
  dfx canister update-settings icrc1 --add-controller "$MIGRATION_CONTROLLER"
fi
