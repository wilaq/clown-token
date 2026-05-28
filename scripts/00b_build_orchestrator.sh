#!/usr/bin/env bash
# Build the migration orchestrator rust canister.
#
# Outputs:
#   vendor/migration_orchestrator.wasm.gz
#   canisters/migration_orchestrator/migration_orchestrator.did
#
# Requires: rustc, cargo, wasm32-unknown-unknown target, ic-wasm, candid-extractor.

set -euo pipefail
cd "$(dirname "$0")/.."

if ! rustup target list --installed 2>/dev/null | grep -q wasm32-unknown-unknown; then
  echo "[00b] installing rust wasm target"
  rustup target add wasm32-unknown-unknown
fi
for tool in ic-wasm candid-extractor; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "[00b] installing $tool via cargo (one-time, slow)"
    cargo install "$tool"
  fi
done

echo "[00b] cargo build --release --target wasm32-unknown-unknown -p migration_orchestrator"
(
  cd canisters/migration_orchestrator
  cargo build --release --target wasm32-unknown-unknown
)

RAW=canisters/migration_orchestrator/target/wasm32-unknown-unknown/release/migration_orchestrator.wasm
mkdir -p vendor
ic-wasm "$RAW" -o vendor/migration_orchestrator.wasm shrink
gzip -fk vendor/migration_orchestrator.wasm
candid-extractor "$RAW" > canisters/migration_orchestrator/migration_orchestrator.did

echo "[00b] -> vendor/migration_orchestrator.wasm.gz ($(du -h vendor/migration_orchestrator.wasm.gz | cut -f1))"
echo "[00b] -> canisters/migration_orchestrator/migration_orchestrator.did"
