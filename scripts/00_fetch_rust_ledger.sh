#!/usr/bin/env bash
# Download the official dfinity rust ic-icrc1-ledger wasm + candid.
#
# Output: vendor/icrc1-ledger-official.wasm.gz, vendor/ledger.did
#
# We use the u64 token variant (`ic-icrc1-ledger.wasm.gz`). u256 will fail to
# deserialize against u64 state. Pin RELEASE to a specific tag for reproducibility.
#
# The ICRC ledger has its own release cadence on dfinity/ic — tags look like
# `ledger-suite-icrc-YYYY-MM-DD`, separate from the main IC release tags.

set -euo pipefail

cd "$(dirname "$0")/.."

RELEASE="${RELEASE:-ledger-suite-icrc-2026-03-09}"
VENDOR="vendor"
mkdir -p "$VENDOR"

if [[ -s "$VENDOR/icrc1-ledger-official.wasm.gz" && -s "$VENDOR/ledger.did" ]]; then
  echo "[00] already have vendor/icrc1-ledger-official.wasm.gz and vendor/ledger.did — skipping"
  echo "     (delete them and rerun to refresh)"
  exit 0
fi

echo "[00] fetching $RELEASE from dfinity/ic"

# Download the wasm + the candid + the SHA256SUMS for integrity.
gh release download "$RELEASE" -R dfinity/ic \
  --pattern 'ic-icrc1-ledger.wasm.gz' \
  --pattern 'ledger.did' \
  --pattern 'SHA256SUMS' \
  --dir "$VENDOR"

# Verify hash against the SHA256SUMS file.
pushd "$VENDOR" >/dev/null
if grep 'ic-icrc1-ledger.wasm.gz' SHA256SUMS | sha256sum -c -; then
  echo "[00] sha256 OK"
else
  echo "[00] ERROR: sha256 mismatch for ic-icrc1-ledger.wasm.gz" >&2
  exit 1
fi
popd >/dev/null

mv "$VENDOR/ic-icrc1-ledger.wasm.gz" "$VENDOR/icrc1-ledger-official.wasm.gz"
echo "[00] -> $VENDOR/icrc1-ledger-official.wasm.gz"
echo "[00] -> $VENDOR/ledger.did"

rm -f "$VENDOR/SHA256SUMS"
echo "[00] done (release: $RELEASE)"
