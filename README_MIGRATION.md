# CLOWN ledger migration — local test suite

Local-replica test rig that:
1. Reproduces the "2000 index drift" archive failure on the existing motoko ledger.
2. Migrates the resulting state into a modern ICRC-3 rust ledger via two paths.
3. Verifies post-migration balances and (for Path C) preserved tx history.

The deployed CLOWN ledger is at canister `iwv6l-6iaaa-aaaal-ajjjq-cai`. **This suite never touches mainnet.**

See [the design plan](../.claude/plans/had-this-convo-with-lucky-fog.md) for full context.

## Prereqs

```
dfx                 (see "Toolchain matrix" below — version selection matters)
mops                (Motoko package manager)
node                (>= 20)
gh                  (authenticated; needed for downloads from dfinity/ic)
rust + wasm32-unknown-unknown target   (only if you want Path C)
```

One-shot setup:
```
make migration-deps
```

## Toolchain matrix (important)

This branch is set up for **modern dfx (0.30.2)** with the following baseline changes from the mainnet-deploy toolchain (already committed):

- `mops.toml`: `base = "0.13.0"` (mainnet deploy was on `0.9.8`)
- `dfx.json`: `"dfx": "0.30.2"` (mainnet deploy was on `0.16.1`)
- `Archive.mo`: actor class declared `persistent`; `original_canister_id` declared `transient`
- `Token.mo`: actor class declared `persistent`

These are minimal annotation changes required by moc 0.16's stricter `transient` / `persistent` rules. They are semantically equivalent to the deployed wasm — the test harness's drift behavior is the same.

**Consequence:** `scripts/01_verify_deployed_hash.sh` will report MISMATCH against mainnet. That's expected and noted in the script's output; the hash check is informational.

If you specifically need byte-for-byte mainnet equivalence, see `git revert` of this branch's baseline commit and look at older `ledger-suite-icrc-*` releases that pre-date `ic0.cost_create_canister` (the management-canister API that dfx 0.16's replica doesn't support).

## Two migration paths

| Path | What it preserves | Effort | Status |
|---|---|---|---|
| **A** — balance-only via official rust ledger | final balances per holder | ~ ready | scripted end-to-end |
| **C** — paginated `import_blocks` via *patched* rust ledger | operations, indices, timestamps; **not** original block hashes | 2–3 dev-days of rust work + adapter | scaffolded; rust patch is a TODO (see `patches/BUILD.md`) |

Path B (replay against the official rust ledger) was dropped — Path C strictly dominates it.

## Run the Path-A end-to-end test

```
make migration-test
```

That target runs, in order:
1. `make migration-deps` — `npm install`, `dfx cache install`, `mops install`
2. `make migration-fetch` — download dfinity rust ledger wasm + did into `vendor/`
3. `make migration-deploy` — apply the local mint-enable patch to `Token.mo`, deploy CLOWN locally with 300B cycles (low, to trigger the drift)
4. `make migration-generate` — generate 10k random transfers
5. `make migration-snapshot` — walk the ledger and any archives, dump to `out/snapshot.ndjson`
6. `make migration-diff` — compare against `out/tx_log.ndjson`; assert drift was reproduced
7. `make migration-balances` — derive final balances from the snapshot, deploy `icrc3-official` with `initial_balances`
8. `make migration-verify` — `icrc1_balance_of` per principal on both ledgers; report mismatches

Output you should care about:
- `out/04_diff.json` — has `drift_reproduced: true` when the test reproduces the prod symptom
- `out/verify_report.json` — has `paths.official.balance_match: true` when Path A passes
- `out/state_log.ndjson` — time series of `get_total_tx` vs `get_archive_stored_txs`; the gap shows the drift

## Run Path C (full tx history)

Path C requires hand-authoring a Rust patch against the dfinity icrc-ledger that adds:
- An admin-only `import_blocks(vec EncodedBlock) -> Result<u64, String>` endpoint.
- An `import_mode` flag in `InitArgs` so the ledger boots in a draining state.
- A `finalize_import()` endpoint to flip to live.

The full design is in [patches/BUILD.md](patches/BUILD.md). When the patch lands at `patches/icrc1-ledger-import-blocks.patch`:

```
make migration-build-patched   # sparse-checkout dfinity/ic, apply patch, build wasm
make migration-inject          # deploy patched ledger; paginate import; finalize
make migration-verify          # compares both Path A and Path C ledgers
```

You'll also need to flesh out `scripts/lib/block_codec.mjs` — it converts a motoko `T.Transaction` (from `snapshot.ndjson`) into the rust ledger's `EncodedBlock` (CBOR per the ICRC-1 representation-independent hash spec).

## Important: the local mint-enable patch

`scripts/02_deploy_local.sh` applies `patches/enable_mint_local_only.patch` to `src/ICRC1/Canisters/Token.mo`. This re-enables the public `mint` function so the test generator can seed test identities. **This patch must NOT be merged to `main` or deployed to mainnet.** Revert before committing:

```
git checkout src/ICRC1/Canisters/Token.mo
```

## Tunables

Env vars on the relevant make / script invocations:

| Var | Default | Notes |
|---|---|---|
| `WITH_CYCLES` | `300000000000` | Initial cycles for the local icrc1 canister. Lower → drift more reliable |
| `N_TXS` | `10000` | How many random transfers to generate |
| `FRESH_DST_PROB` | `0.3` | Fraction of transfers whose destination is a brand-new principal |
| `CHECK_EVERY` | `50` | Snapshot ledger state every N successful txs |
| `FEE` | `50000` | Transfer fee |
| `RELEASE` | `release-2026-05-07_04-27-base` | dfinity/ic release tag for the rust ledger wasm |
| `CHUNK` | `1000` | Blocks per `import_blocks` call (≤1MB ingress limit) |

## Cleanup

```
make migration-clean    # wipes out/ and .dfx/
git checkout src/ICRC1/Canisters/Token.mo   # revert the mint-enable patch
dfx stop
```

## Files

```
scripts/
  00_fetch_rust_ledger.sh        download official rust icrc-ledger
  01_verify_deployed_hash.sh     compare local build to mainnet module hash
  02_deploy_local.sh             deploy CLOWN locally, low cycles
  03_generate_txs.mjs            generate 10k random transfers
  04_snapshot_txs.mjs            walk ledger + archives, dump to ndjson
  04b_diff_snapshot.mjs          diff snapshot vs tx_log, detect drift
  05a_migrate_balances.mjs       Path A: balance-only seed
  05c1_build_patched.sh          Path C: build patched rust ledger
  05c2_migrate_inject.mjs        Path C: paginated import_blocks + finalize
  06_verify.mjs                  per-principal balance verification
  lib/agent.mjs                  shared @dfinity/agent setup
  lib/idl_clown.mjs              IDL for the existing motoko ledger
  lib/io.mjs                     ndjson helpers
  lib/block_codec.mjs            (stub) Motoko Transaction → rust EncodedBlock
patches/
  enable_mint_local_only.patch   local-test-only Token.mo mint re-enable
  icrc1-ledger-import-blocks.patch    (to author) rust ledger fork
  BUILD.md                       design spec + manual build instructions
```
