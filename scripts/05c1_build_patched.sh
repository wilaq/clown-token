#!/usr/bin/env bash
# Build the patched rust icrc-ledger that exposes `import_blocks` + `finalize_import`.
#
# This script only runs end-to-end once patches/icrc1-ledger-import-blocks.patch
# has been authored against the sparse-checkout. Until then, see patches/BUILD.md
# for the design + manual build instructions.
#
# Outputs (when complete):
#   vendor/icrc1-ledger-patched.wasm.gz
#   vendor/ledger-patched.did

set -euo pipefail
cd "$(dirname "$0")/.."

RELEASE="${RELEASE:-release-2026-05-07_04-27-base}"
SRC="vendor/dfinity-ic"
PATCH="patches/icrc1-ledger-import-blocks.patch"

if [[ ! -f "$PATCH" ]]; then
  cat <<EOF >&2
[05c1] No $PATCH found.

This is the rust-side fork that adds the import_blocks endpoint to the dfinity
icrc-ledger. It is non-trivial Rust work (~150-300 LoC). See patches/BUILD.md for
the full design and step-by-step build instructions. Skip Path C and use Path A
(scripts/05a_migrate_balances.mjs) if you don't need tx-history preservation.
EOF
  exit 2
fi

# 1) Sparse-checkout the rust source if missing.
if [[ ! -d "$SRC/.git" ]]; then
  echo "[05c1] sparse-checkout dfinity/ic@$RELEASE"
  git clone --filter=blob:none --no-checkout -b "$RELEASE" \
      https://github.com/dfinity/ic "$SRC"
  pushd "$SRC" >/dev/null
  git sparse-checkout init --cone
  git sparse-checkout set rs/ledger_suite rs/rust_canisters rs/types \
      Cargo.toml Cargo.lock rust-toolchain.toml
  git checkout "$RELEASE"
  popd >/dev/null
else
  echo "[05c1] $SRC already cloned, checking out $RELEASE"
  (cd "$SRC" && git fetch origin "$RELEASE" --depth=1 && git checkout "$RELEASE")
fi

# 2) Apply the patch (idempotent).
pushd "$SRC" >/dev/null
if git apply --check "../../$PATCH" 2>/dev/null; then
  git apply "../../$PATCH"
  echo "[05c1] patch applied"
else
  echo "[05c1] patch already applied or partially applied — skipping"
fi

# 3) Build. Prefer cargo over bazel for portability.
if ! rustup show active-toolchain >/dev/null 2>&1; then
  rustup show
fi
if ! rustup target list --installed | grep -q wasm32-unknown-unknown; then
  rustup target add wasm32-unknown-unknown
fi

cargo build --release --target wasm32-unknown-unknown -p ic-icrc1-ledger
WASM_RAW="target/wasm32-unknown-unknown/release/ic_icrc1_ledger.wasm"
if [[ ! -f "$WASM_RAW" ]]; then
  echo "[05c1] ERROR: build did not produce $WASM_RAW" >&2
  exit 1
fi

# Shrink via ic-wasm if available.
if command -v ic-wasm >/dev/null 2>&1; then
  ic-wasm "$WASM_RAW" -o ../icrc1-ledger-patched.wasm shrink
else
  cp "$WASM_RAW" ../icrc1-ledger-patched.wasm
fi
gzip -fk ../icrc1-ledger-patched.wasm
cp rs/ledger_suite/icrc1/ledger/ledger.did ../ledger-patched.did
popd >/dev/null

echo "[05c1] -> vendor/icrc1-ledger-patched.wasm.gz"
echo "[05c1] -> vendor/ledger-patched.did"
