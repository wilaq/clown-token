#!/usr/bin/env bash
# Build the CLOWN-patched dfinity rust icrc-ledger.
#
# What it does:
#   1. Shallow-clone dfinity/ic at the pinned release tag (idempotent).
#   2. Apply clown_custom_queries.patch (the committed source patch).
#   3. cargo build --release --target wasm32-unknown-unknown -p ic-icrc1-ledger.
#   4. ic-wasm shrink + gzip -9.
#   5. Write to vendor/icrc1-ledger-clown.wasm.gz (consumed by 02b at deploy time).
#
# Requires: rustc + cargo + wasm32 target (orchestrator build uses these too),
# ic-wasm + gzip. Network access for the dfinity/ic shallow clone (first run).
#
# Outputs:
#   vendor/icrc1-ledger-clown.wasm.gz   (the patched ledger we install on the
#                                        migrated canister at step D)
#
# The stock prebuilt dfinity wasm at vendor/icrc1-ledger-official.wasm.gz is
# left untouched as the baseline; 02b picks the patched one if present.

set -euo pipefail
cd "$(dirname "$0")/.."

RELEASE="${RELEASE:-ledger-suite-icrc-2026-03-09}"
CLONE_DIR="${CLONE_DIR:-/tmp/dfinity-ic}"
PATCH_FILE="$PWD/clown_custom_queries.patch"
OUT="vendor/icrc1-ledger-clown.wasm.gz"

if [[ ! -f "$PATCH_FILE" ]]; then
  echo "[00c] ERROR: $PATCH_FILE missing — this script needs the committed patch" >&2
  exit 1
fi

# Reuse the vendored, E2E-validated artifact unless FORCE_REBUILD=1. A from-
# scratch rebuild is NOT fully scripted: the committed patch carries a
# "Binary files differ" stub for ic-icrc1-archive.wasm.gz (the archive node
# wasm with icrc3_get_blocks exported), which `git apply` cannot materialize —
# it must be rebuilt and re-embedded per RUST_CUSTOM_QUERIES_PATCH.md
# ("CRITICAL — rebuild the archive canister wasm FIRST").
if [[ -f "$OUT" && "${FORCE_REBUILD:-0}" != "1" ]]; then
  echo "[00c] $OUT exists ($(du -h "$OUT" | cut -f1), sha256 $(sha256sum "$OUT" | cut -c1-16)…) — skipping build (FORCE_REBUILD=1 to rebuild; see RUST_CUSTOM_QUERIES_PATCH.md for the archive-wasm re-embed step)"
  exit 0
fi

# 1) Clone (idempotent: reuse the dir if it's already at the right tag).
if [[ -d "$CLONE_DIR/.git" ]]; then
  CURRENT_HEAD=$(git -C "$CLONE_DIR" rev-parse HEAD)
  EXPECTED_HEAD=$(git -C "$CLONE_DIR" rev-parse "$RELEASE" 2>/dev/null || true)
  if [[ "$CURRENT_HEAD" == "$EXPECTED_HEAD" || -n "$EXPECTED_HEAD" ]]; then
    echo "[00c] reusing $CLONE_DIR @ $RELEASE"
    git -C "$CLONE_DIR" checkout --force "$RELEASE" 2>/dev/null || true
    git -C "$CLONE_DIR" reset --hard HEAD 2>/dev/null || true
  fi
else
  echo "[00c] cloning dfinity/ic @ $RELEASE → $CLONE_DIR (shallow)"
  git clone --depth=1 --branch="$RELEASE" https://github.com/dfinity/ic.git "$CLONE_DIR"
fi

# 2) Apply the patch.
echo "[00c] applying $PATCH_FILE"
git -C "$CLONE_DIR" apply --check "$PATCH_FILE"
git -C "$CLONE_DIR" apply "$PATCH_FILE"

# 3) Build (cargo).
echo "[00c] cargo build --release --target wasm32-unknown-unknown -p ic-icrc1-ledger"
( cd "$CLONE_DIR" && cargo build --release --target wasm32-unknown-unknown -p ic-icrc1-ledger )

RAW="$CLONE_DIR/target/wasm32-unknown-unknown/release/ic-icrc1-ledger.wasm"
if [[ ! -f "$RAW" ]]; then
  echo "[00c] ERROR: expected wasm at $RAW not produced" >&2
  exit 1
fi

# 4) Shrink + gzip.
TMP="$(mktemp -d)"
ic-wasm "$RAW" -o "$TMP/ledger.wasm" shrink
gzip -fk -9 "$TMP/ledger.wasm"

# 5) Install into vendor/.
mkdir -p vendor
mv "$TMP/ledger.wasm.gz" "$OUT"
rm -rf "$TMP"

echo "[00c] -> $OUT ($(du -h "$OUT" | cut -f1), sha256 $(sha256sum "$OUT" | cut -c1-16)…)"
echo "[00c] next: 02b will pick up the patched wasm automatically (existsSync check)."
