#!/usr/bin/env bash
# Build a CLASSIC-persistence CLOWN wasm with dfx 0.16.1 / moc 0.10 — the
# mainnet deploy toolchain — because base-0.9.8 / classic code does not compile
# under moc 0.16. Uses a git worktree so the migration-test-suite checkout stays
# untouched.
#
# Parameterized by BUILD_BRANCH (default `main` = joeyboeyy's truly original
# deployed code: classic persistence, mint disabled, 200B archive constant).
# Pass BUILD_BRANCH=migration-endpoints to build the classic upgrade target
# (same persistence format + set_readonly/list_balances + read-only gate) — the
# wasm SNS proposal #1 ships for the classic->classic in-place upgrade.
#
# Env:
#   BUILD_BRANCH    git branch to build       (default main)
#   BUILD_WORKTREE  worktree dir              (default rehearsal/original-src)
#   BUILD_OUT       output wasm path          (default rehearsal/icrc1-original.wasm)

set -euo pipefail
cd "$(dirname "$0")/.."
export DFX_WARNING="${DFX_WARNING:--version_check}"

BUILD_BRANCH="${BUILD_BRANCH:-main}"
WORKTREE="${BUILD_WORKTREE:-rehearsal/original-src}"
OUT_WASM="${BUILD_OUT:-rehearsal/icrc1-original.wasm}"
DFX_016="/home/d/.local/share/dfx/versions/0.16.1/dfx"

mkdir -p rehearsal

# These wasms are built from immutable git branches, so reuse an existing one
# unless FORCE_REBUILD=1 (or `make migration-clean`, which deletes them).
if [[ -f "$OUT_WASM" && "${FORCE_REBUILD:-0}" != "1" ]]; then
  echo "[08] $OUT_WASM exists ($(du -h "$OUT_WASM" | cut -f1)) — skipping build (FORCE_REBUILD=1 to rebuild)"
  exit 0
fi

if [[ ! -x "$DFX_016" ]]; then
  echo "[08] ERROR: dfx 0.16.1 not found at $DFX_016 (dfxvm install 0.16.1)" >&2
  exit 1
fi
# Bridge the legacy ~/.cache path dfx forwarding expects.
mkdir -p /home/d/.cache/dfinity/versions
[[ -e /home/d/.cache/dfinity/versions/0.16.1 ]] || \
  ln -s /home/d/.local/share/dfx/versions/0.16.1 /home/d/.cache/dfinity/versions/0.16.1

# dfx's moc-wrapper resolves moc via the `dfx` on PATH (the global symlink), not
# the dfx binary we invoke directly. Point the global symlink at 0.16.1 for the
# build so moc 0.10 is used; restore on exit. Also pin DFX_MOC_PATH as a belt.
DFX_LINK="/home/d/.local/share/dfx/bin/dfx"
PRIOR_LINK="$(readlink "$DFX_LINK" 2>/dev/null || true)"
ln -sf "$DFX_016" "$DFX_LINK"
export DFX_MOC_PATH="/home/d/.cache/dfinity/versions/0.16.1/moc"
restore_link() { [[ -n "$PRIOR_LINK" ]] && ln -sf "$PRIOR_LINK" "$DFX_LINK" || true; }
trap restore_link EXIT

# 1) Worktree @ $BUILD_BRANCH (idempotent).
if [[ ! -d "$WORKTREE/.git" && ! -f "$WORKTREE/.git" ]]; then
  echo "[08] adding worktree $WORKTREE @ $BUILD_BRANCH"
  git worktree add "$WORKTREE" "$BUILD_BRANCH"
else
  echo "[08] worktree $WORKTREE already present; resetting to $BUILD_BRANCH"
  ( cd "$WORKTREE" && git checkout "$BUILD_BRANCH" && git reset --hard "$BUILD_BRANCH" )
fi

# 2) Build with dfx 0.16.1 / moc 0.10.
(
  cd "$WORKTREE"
  ln -sf "$DFX_016" .dfxbin 2>/dev/null || true
  echo "[08] mops install (original deps: base 0.9.8 …)"
  mops install >/dev/null 2>&1
  echo "[08] dfx build icrc1 (moc 0.10)"
  "$DFX_016" start --background --clean >/tmp/dfx-08.log 2>&1
  sleep 6
  "$DFX_016" canister create icrc1 --no-wallet >/dev/null
  "$DFX_016" build icrc1
  "$DFX_016" stop >/dev/null 2>&1 || true
)

# 3) Copy the artifact out.
SRC_WASM="$WORKTREE/.dfx/local/canisters/icrc1/icrc1.wasm"
if [[ ! -f "$SRC_WASM" ]]; then
  echo "[08] ERROR: original wasm not found at $SRC_WASM" >&2
  exit 1
fi
cp "$SRC_WASM" "$OUT_WASM"
echo "[08] -> $OUT_WASM ($(du -h "$OUT_WASM" | cut -f1)) [branch $BUILD_BRANCH]"
