#!/usr/bin/env bash
# Compare the locally-built CLOWN wasm against the deployed mainnet module hash.
#
# Outputs: out/verify_hash.json with { local_hash_gzipped, local_hash_uncompressed,
#          mainnet_hash, status: "MATCH" | "MISMATCH" }.
#
# CAVEAT: motoko builds are only deterministic when dfx, moc, and every mops dep
# version matches the deploy-time toolchain. mops.toml uses fuzzy pins, so a
# fresh `mops install` may differ from what was deployed. MISMATCH here is most
# likely build-env drift, not source divergence. See plan §Step 1.
#
# To rebuild with a pinned toolchain, run inside a container:
#   docker run --rm -v "$PWD:/work" -w /work dfinity/dfx:0.16.1 bash -c \
#     "dfx cache install && mops install && dfx build icrc1 && \
#      sha256sum .dfx/local/canisters/icrc1/icrc1.wasm"

set -euo pipefail

cd "$(dirname "$0")/.."

export DFX_WARNING="${DFX_WARNING:--version_check}"

CANISTER_ID="${CANISTER_ID:-iwv6l-6iaaa-aaaal-ajjjq-cai}"
mkdir -p out

echo "[01] fetching mainnet module hash for $CANISTER_ID"
MAINNET_INFO=$(dfx canister --network ic info "$CANISTER_ID" 2>&1)
MAINNET_HASH=$(echo "$MAINNET_INFO" | awk '/Module hash:/ {print $3}')
if [[ -z "$MAINNET_HASH" ]]; then
  echo "[01] ERROR: failed to extract module hash" >&2
  echo "$MAINNET_INFO" >&2
  exit 1
fi
MAINNET_HASH="${MAINNET_HASH#0x}"
echo "[01] mainnet hash: 0x$MAINNET_HASH"

echo "[01] starting local replica (clean) to build wasm"
dfx start --background --clean >/tmp/dfx-01.log 2>&1 || true
trap "dfx stop >/dev/null 2>&1 || true" EXIT

dfx canister create icrc1 --no-wallet >/dev/null
dfx build icrc1

# The build output lives under .dfx/local/canisters/icrc1/. dfx versions differ:
# 0.16 puts it as icrc1.wasm, newer versions may gzip.
WASM=""
for candidate in \
    .dfx/local/canisters/icrc1/icrc1.wasm \
    .dfx/local/canisters/icrc1/icrc1.wasm.gz \
    .dfx/ic/canisters/icrc1/icrc1.wasm \
    .dfx/ic/canisters/icrc1/icrc1.wasm.gz; do
  if [[ -f "$candidate" ]]; then WASM="$candidate"; break; fi
done

if [[ -z "$WASM" ]]; then
  echo "[01] ERROR: could not locate built wasm under .dfx/" >&2
  find .dfx -name '*.wasm*' 2>&1 | head -20 >&2
  exit 1
fi
echo "[01] built wasm: $WASM"

# Compute both gzipped and uncompressed hashes.
if [[ "$WASM" == *.gz ]]; then
  GZ_HASH=$(sha256sum "$WASM" | awk '{print $1}')
  RAW_HASH=$(gunzip -c "$WASM" | sha256sum | awk '{print $1}')
else
  RAW_HASH=$(sha256sum "$WASM" | awk '{print $1}')
  GZ_HASH=$(gzip -nc "$WASM" | sha256sum | awk '{print $1}')
fi

echo "[01] local wasm hash (raw):      0x$RAW_HASH"
echo "[01] local wasm hash (gzipped):  0x$GZ_HASH"

STATUS="MISMATCH"
if [[ "$RAW_HASH" == "$MAINNET_HASH" || "$GZ_HASH" == "$MAINNET_HASH" ]]; then
  STATUS="MATCH"
fi

cat > out/verify_hash.json <<EOF
{
  "canister_id": "$CANISTER_ID",
  "mainnet_hash": "0x$MAINNET_HASH",
  "local_hash_uncompressed": "0x$RAW_HASH",
  "local_hash_gzipped": "0x$GZ_HASH",
  "status": "$STATUS",
  "note": "MISMATCH is most likely build-env drift (dfx/moc/mops versions). To diagnose, rebuild in a pinned docker image with dfx 0.16.1 (the deploy-time version)."
}
EOF

echo "[01] -> out/verify_hash.json"
echo "[01] status: $STATUS"
