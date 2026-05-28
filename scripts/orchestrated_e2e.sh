#!/usr/bin/env bash
# End-to-end orchestrated migration test:
#   1. Clean local replica
#   2. Pre-allocate both canister ids
#   3. Apply mint patch + build + install icrc1 with migration_controller = orchestrator id
#   4. Install orchestrator wasm with source_canister_id = icrc1 id
#   5. Add orchestrator as a controller of icrc1
#   6. Generate test traffic
#   7. Run the orchestrator's execute_all() flow
#
# Env knobs:
#   WITH_CYCLES_SRC    cycles for the icrc1 canister (default 50T)
#   WITH_CYCLES_ORCH   cycles for the orchestrator   (default 10T)
#   N_TXS              transactions to generate      (default 100)
#   N_HOLDERS_SEED     dfx-identity holders          (default 5)
#   N_RANDOM_HOLDERS   in-process random holders     (default 50)
#   IN_FLIGHT          tx-gen concurrency            (default 20)

set -euo pipefail
cd "$(dirname "$0")/.."

WITH_CYCLES_SRC="${WITH_CYCLES_SRC:-50000000000000}"
WITH_CYCLES_ORCH="${WITH_CYCLES_ORCH:-10000000000000}"
N_TXS="${N_TXS:-100}"
N_HOLDERS_SEED="${N_HOLDERS_SEED:-5}"
N_RANDOM_HOLDERS="${N_RANDOM_HOLDERS:-50}"
IN_FLIGHT="${IN_FLIGHT:-20}"

mkdir -p out

# Switch dfx to the unencrypted `default` identity for the duration of the
# orchestrated flow, so the agent-js scripts can load the same PEM that runs
# dfx commands here. Restore the previous identity on exit.
PRIOR_IDENTITY="$(dfx identity whoami 2>/dev/null || echo default)"
trap 'dfx identity use "$PRIOR_IDENTITY" >/dev/null 2>&1 || true; [[ -f canister_ids.json.bak && ! -f canister_ids.json ]] && mv canister_ids.json.bak canister_ids.json || true' EXIT
if [[ "$PRIOR_IDENTITY" != "default" ]]; then
  echo "[orch] switching from identity '$PRIOR_IDENTITY' to 'default' for this run"
  dfx identity use default
fi

# Step 0: clean replica, identities (re-uses 02_deploy_local.sh's logic by extracting
# the parts we need rather than calling it — 02 does its own dfx start --clean which
# would wipe the orchestrator allocation if we let 02 run after.)
echo "[orch] cleaning replica state"
dfx stop >/dev/null 2>&1 || true
# Kill any stragglers that hold port 4943 (dfx stop sometimes returns before processes exit).
for proc in icx-proxy ic-https-outcalls-adapter pocket-ic dfx_replica; do
  pkill -9 -f "$proc" 2>/dev/null || true
done
# Wait for port 4943 to actually be free.
for i in 1 2 3 4 5 6 7 8 9 10; do
  if ! (ss -tln 2>/dev/null | grep -q ':4943 '); then
    break
  fi
  echo "[orch] waiting for port 4943 to free (attempt $i)"
  sleep 2
done
rm -rf .dfx /home/d/.local/share/dfx/network/local /tmp/dfx-orch.log canister_ids.json.bak
mv canister_ids.json canister_ids.json.bak 2>/dev/null || true

# Apply mint-enable patch idempotently.
if grep -q "LOCAL-TEST-ONLY: mint is enabled" src/ICRC1/Canisters/Token.mo; then
  echo "[orch] mint-enable patch already applied"
else
  echo "[orch] applying patches/enable_mint_local_only.patch"
  patch -p1 < patches/enable_mint_local_only.patch
fi

echo "[orch] starting clean replica"
dfx start --background --clean >/tmp/dfx-orch.log 2>&1
sleep 4

# Test identities
echo "[orch] creating test identities"
for n in minter alice bob carol dave erin frankid gina hank ivan judy; do
  dfx identity new --storage-mode=plaintext "$n" 2>/dev/null || true
done
MINTER_PRINCIPAL=$(dfx --identity minter identity get-principal)
echo "[orch] minter principal: $MINTER_PRINCIPAL"

# Step 1: pre-allocate both canister ids.
echo "[orch] creating icrc1 canister (--with-cycles $WITH_CYCLES_SRC)"
dfx canister create icrc1 --no-wallet --with-cycles "$WITH_CYCLES_SRC"
SRC_ID=$(dfx canister id icrc1)

echo "[orch] creating migration_orchestrator (--with-cycles $WITH_CYCLES_ORCH)"
dfx canister create migration_orchestrator --no-wallet --with-cycles "$WITH_CYCLES_ORCH"
ORCH_ID=$(dfx canister id migration_orchestrator)

echo "[orch] source id: $SRC_ID"
echo "[orch] orchestrator id: $ORCH_ID"

# Step 2: build + install icrc1 with migration_controller = orchestrator id.
FEE=50000
MAX_SUPPLY=1000000000000000000
MIN_BURN=10000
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
    migration_controller = opt principal "$ORCH_ID";
})
EOF

echo "[orch] building icrc1"
dfx build icrc1

echo "[orch] installing icrc1"
dfx canister install icrc1 --argument-file out/init_local.txt --mode reinstall --yes

# Step 3: add orchestrator as a controller of source so install_code works later.
echo "[orch] adding $ORCH_ID as controller of icrc1"
dfx canister update-settings icrc1 --add-controller "$ORCH_ID"

# Step 4: generate test traffic on the source ledger (BEFORE deploying the
# orchestrator, so the operator checkpoint it captures reflects the final
# post-traffic supply — audit fix A1).
echo "[orch] generating $N_TXS test transactions"
N_TXS=$N_TXS N_HOLDERS_SEED=$N_HOLDERS_SEED N_RANDOM_HOLDERS=$N_RANDOM_HOLDERS \
  IN_FLIGHT=$IN_FLIGHT PROGRESS_EVERY=20 CHECK_EVERY=50 \
  node scripts/03_generate_txs.mjs

# Step 5: install orchestrator wasm + init. Runs after traffic so it captures
# the source's live params/metadata/supply; arm the operator checkpoint.
echo "[orch] installing migration_orchestrator (via 02b_deploy_orchestrator.mjs)"
ARM_CHECKPOINT=1 node scripts/02b_deploy_orchestrator.mjs

# Step 6: drive the orchestrator state machine.
echo "[orch] executing migration"
node scripts/07_execute_migration.mjs
