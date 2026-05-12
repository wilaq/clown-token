# CLOWN ledger migration — local test suite

Local-replica test rig: snapshot the existing motoko CLOWN ledger's per-account balances and reinstall the canister with a fresh dfinity rust `ic-icrc1-ledger` seeded via `initial_balances`. The new ledger is ICRC-1 / ICRC-2 / ICRC-3 compliant.

The deployed CLOWN ledger is at mainnet canister `iwv6l-6iaaa-aaaal-ajjjq-cai`. **This suite never touches mainnet.**

## What the flow does

1. **Deploy a local CLOWN ledger** with the mainnet source (mint patched on a local-only branch).
2. **Generate transactions** to produce a realistic ledger state: mints to N holders, then random transfers among them.
3. **Snapshot balances** by reading `icrc1_balance_of` for every known principal.
4. **Migrate**: deploy the official dfinity rust icrc-ledger with `initial_balances` derived from the snapshot.
5. **Verify**: per-principal balance and total-supply checks against the migrated ledger.

No tx history is preserved — the new ledger starts at block 0 with one synthetic mint per snapshot entry. That matches Tirex's "Option A" production playbook.

## Test profiles

| Profile | Cycles | N txs | N holders | Drift? | Wall time | When to use |
|---|---|---|---|---|---|---|
| **smoke** (`make migration-test`) | 800 B | 30 | 5 | no | <1 min | Pipeline validation |
| **realistic** (`make migration-test-realistic`) | 50 T | 3 000 attempts | 2 510 | **yes** | ~3-4 min | Reproduce mainnet drift; prove migration is robust against it |
| **drift** (`make migration-test-drift`) | 800 B | 3000 | 10 | partial | ~5 min | Cycle-starvation flavor of drift (canister runs out, not archive fee) |
| **scale** (`make migration-test-scale`) | 80 T | 100 000 | 10 010 | no | ~30-60 min | Production-realistic scale, no drift (assumes archive-cycle fix) |

All four use the same scripts; only env vars differ. The realistic profile additionally applies `patches/mainnet_archive_cycles_drift.patch` to revert `lib.mo`'s archive-spawn cycle constant from the committed 1 T (the upgrade recommendation) back to the original 200 B (matches the deployed mainnet wasm). The patch is reverted automatically at the end of the run.

### What the realistic profile actually proves

The mainnet CLOWN ledger has been in perpetual drift since the IC's `create_canister` fee outgrew the hardcoded 200 B constant. Despite that:
- `icrc1_balance_of` returns the correct authoritative balance for every account (state mutations commit before the failed archive `await`).
- `icrc1_total_supply` matches `sum(icrc1_balance_of(holders))`.
- A migration that *snapshots balances* and *seeds them into a fresh ICRC-3 ledger via `initial_balances`* preserves every user's holdings perfectly, without needing to recover the stranded tx history.

The realistic test reproduces this end-to-end in ~3 minutes on a local replica.

## Prereqs

```
dfx                 (0.30.2 — see toolchain note below)
mops                (Motoko package manager)
node                (>= 20)
gh                  (authenticated; needed for fetching the rust ledger wasm)
```

One-shot setup:
```
make migration-deps
```

## Quick start

```
make migration-test
```

On a clean run you should see:
```
[official] PASS balance_match=true supply_match=true mismatches=0
```

## Files written to `out/`

| File | Written by | Contents |
|---|---|---|
| `deploy_state.json` | 02 | Local CLOWN canister id, cycles, supply at deploy |
| `tx_log.ndjson` | 03 | One line per successful tx (mint or transfer) |
| `tx_errors.ndjson` | 03 | One line per failed call (InsufficientFunds, etc.) |
| `state_log.ndjson` | 03 | Ledger state snapshots taken at intervals during generation |
| `accounts.json` | 03 | Every principal we know about (test ids + random in-process holders + minter) |
| `balance_snapshot.ndjson` | 04 | One line per non-zero holder: `{ owner, subaccount, balance }` |
| `04_summary.json` | 04 | Source canister id, minting_account, supply, sanity_supply_match |
| `init_icrc3.txt` | 05 | Candid init args used to install the rust ledger |
| `05_summary.json` | 05 | New canister id, holders seeded, install_supply_match |
| `verify_report.json` | 06 | balance_match, supply_match, mismatches list |

## Toolchain matrix

This branch is set up for **dfx 0.30.2** with these baseline differences from the mainnet-deploy toolchain:

- `mops.toml`: `base = "0.13.0"` (mainnet deploy was on `0.9.8`)
- `dfx.json`: `"dfx": "0.30.2"` (mainnet deploy was on `0.16.1`)
- `Archive.mo` / `Token.mo`: actor classes declared `persistent`; `Archive.mo`'s `original_canister_id` is `transient`; `Token.mo`'s `icrc1_args` is `transient`

These are minimal moc-0.16 annotation requirements, semantically equivalent to the deployed wasm.

`scripts/01_verify_deployed_hash.sh` will report MISMATCH against mainnet because of the toolchain bump. Expected; the script is informational. Skip it during the standard test flow.

## The local mint-enable patch

`scripts/02_deploy_local.sh` applies `patches/enable_mint_local_only.patch` to `src/ICRC1/{Canisters/Token.mo, Transfer.mo, lib.mo}`. This re-enables the public `mint` function so the test generator can seed test identities (mainnet CLOWN's mint is disabled).

**The patch must NOT be merged to main or deployed to mainnet.** Revert before committing:

```
git checkout src/ICRC1/
```

## Principal enumeration — production caveat

ICRC-1/3 have no "list all holders" endpoint. The test rig uses `out/accounts.json` (written by `scripts/03_generate_txs.mjs`) — convenient locally but a non-starter for a real migration since you don't know all real holders ahead of time. Production options:

1. **Walk tx history** of the source ledger (`get_transactions` paginated + archive chain), extract every `from`/`to` ever seen. Slow at scale, no source-ledger changes.
2. **Patch the source ledger** to expose a read-only `list_accounts` query, upgrade, snapshot, then reinstall with the rust ledger. This is Tirex's Option A step 3.

Neither is implemented here. Both are straightforward follow-ups when the team commits to a production migration.

## `initial_balances` size limit

There is no hardcoded cap in the rust ledger — the bound is IC's install_code message size, ~2 MiB.

- Per balance entry (no subaccount): ~40-50 B encoded → ~50 000 holders max
- Per entry (with subaccount): ~70-80 B → ~25 000 holders max

For >25 000 holders, deploy with empty `initial_balances` and post-init `icrc1_transfer` from the minting account in batches (treated as mints by the rust ledger). Not implemented here; ~1 sec replica time per ~500-transfer batch.

## Tunables

Env vars consumed by the scripts (all have sensible defaults per profile):

| Var | Default (smoke) | Notes |
|---|---|---|
| `WITH_CYCLES` | `800_000_000_000` | Initial cycles for the local icrc1 canister. Drift needs ≤ archive-spawn threshold. |
| `N_TXS` | `30` | Number of generated transactions (smoke) |
| `N_HOLDERS_SEED` | `5` | dfx-identity holders (alice, bob, …) |
| `N_RANDOM_HOLDERS` | `0` | Additional in-process random Ed25519 identities |
| `IN_FLIGHT` | `50` | Bounded-concurrency pool size (queries: 100) |
| `PROGRESS_EVERY` | `~N_TXS/100` | Stdout progress log cadence |
| `CHECK_EVERY` | `~N_TXS/50` | Ledger state snapshot cadence into `state_log.ndjson` |
| `FEE` | `50000` | Transfer fee |
| `MINT_PER_HOLDER` | `10000000000000` | Initial mint per seeded holder |
| `RELEASE` | `ledger-suite-icrc-2026-03-09` | dfinity/ic release tag for the rust ledger |

## Cleanup

```
make migration-clean    # wipes out/ and .dfx/
git checkout src/ICRC1/ # revert the local-only mint patch
dfx stop
```

## File layout

```
scripts/
  00_fetch_rust_ledger.sh        download official rust icrc-ledger from dfinity/ic releases
  01_verify_deployed_hash.sh     compare local build hash to mainnet (informational)
  02_deploy_local.sh             deploy CLOWN locally, applies mint patch
  03_generate_txs.mjs            generate mints + random transfers
  04_snapshot_balances.mjs       enumerate principals, query balances
  05_migrate.mjs                 reinstall icrc3-official with initial_balances seed
  06_verify.mjs                  per-principal verification
  lib/
    agent.mjs                    shared @dfinity/agent setup
    idl_clown.mjs                IDL for the motoko CLOWN ledger
    io.mjs                       ndjson helpers
    pool.mjs                     bounded-concurrency executor
patches/
  enable_mint_local_only.patch   local-test-only Token.mo / lib.mo / Transfer.mo mint re-enable
```
