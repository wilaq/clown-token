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
| **orchestrated** (`make migration-test-orchestrated`) | 50 T src + 10 T orch | 100 | ~56 | no | ~1 min | End-to-end test of the on-chain migration orchestrator (the production deliverable) |
| **rehearse** (`make migration-rehearse`) | 50 T src + 10 T orch | 120 | 61 | no | ~6-8 min (faster on re-run) | **Full mainnet sequence from the genuine original wasm**: original `main` build → load txs → classic→classic upgrade to `migration-endpoints` (HARD GATE) → independent **audit cross-check** (`13a`×2 + `13b`) → orchestrated install (paused + empty + loader + expected supply) → chunked `import_balances` → `finalize_migration` (Loading→Locked) → full verify (incl. paused/locked/import-trap/unpause/transfer negatives). See [MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md). |

The first four use the same dfx-driven scripts; only env vars differ. The orchestrated profile additionally deploys a rust canister that *drives the migration entirely from on-chain* — this is the canister that Sneed DAO would pass control to via SNS proposal on mainnet. See "Orchestrated migration" below. The **rehearse** profile is the most faithful: it starts from joeyboeyy's actual deployed `main` code (moc 0.10, classic persistence) and exercises the real upgrade-then-migrate sequence end to end, including the secondary-function parity below.

### What the realistic profile actually proves

The mainnet CLOWN ledger has been in perpetual drift since the IC's `create_canister` fee outgrew the hardcoded 200 B constant. Despite that:
- `icrc1_balance_of` returns the correct authoritative balance for every account (state mutations commit before the failed archive `await`).
- `icrc1_total_supply` matches `sum(icrc1_balance_of(holders))`.
- A migration that *snapshots balances* and *seeds them into a fresh ICRC-3 ledger via `initial_balances`* preserves every user's holdings perfectly, without needing to recover the stranded tx history.

The realistic test reproduces this end-to-end in ~3 minutes on a local replica.

## Orchestrated migration (the production deliverable)

The mainnet upgrade plan from the 12-13 May 2026 chat with Frank/Sergei is:

1. Add two endpoints to the existing motoko ledger via SNS upgrade proposal:
   - `set_readonly(Bool)` — gated on a stored `migration_controller` principal; flips a stable flag that makes `icrc1_transfer` / `mint` / `burn` reject with `TemporarilyUnavailable`.
   - `list_balances(Nat, Nat)` — paginated dump of (Account, Balance) pairs.
   The upgrade arg also sets `migration_controller` to the orchestrator canister id.
2. Pass control of the CLOWN ledger canister to a migration orchestrator canister.
3. Call `orchestrator.execute_all()` from Sneed DAO. The orchestrator:
   - Calls `source.set_readonly(true)` (freezes transfers).
   - Paginates `source.list_balances(...)` to build a snapshot.
   - Calls `aaaaa-aa.install_code(mode=reinstall, wasm=ic-icrc1-ledger.wasm, init={...snapshot})` on the source canister.
   - Verifies the new ledger's `icrc1_total_supply` and samples per-holder balances.
4. Hand control back to Sneed DAO.

The two ledger-side changes live on a dedicated `migration-endpoints` branch (clean diff for proposal review). The orchestrator lives at [canisters/migration_orchestrator/](canisters/migration_orchestrator/) (rust, ic-cdk 0.16). The orchestrator's state machine is `Idle → SettingReadonly → Snapshotting → Installing → Verifying → Done`, all observable via `get_status()`.

To exercise the full flow locally:

```
make migration-test-orchestrated
```

Final stdout when it works:
```
[orchestrator] PASS holders=56 snapshot_supply=1000549999997900000 new_supply=1000549999997900000
```

After this completes, the canister at the *source* id is no longer the motoko ledger — it's the dfinity rust `ic-icrc1-ledger` with all 56 holder balances seeded via `initial_balances`. Verify with:

```
dfx canister call icrc1 icrc1_total_supply           # should match the source's pre-migration supply
dfx canister call icrc1 icrc3_supported_block_types  # returns the ICRC-3 block-type list
```

### Bootstrap sequence

`scripts/orchestrated_e2e.sh` handles the canister-id bootstrap problem: the source ledger's `migration_controller` init arg needs the orchestrator's principal, but dfx allocates ids on `canister create`. We pre-allocate both ids on the same fresh replica session, then install with the right cross-references:

1. `dfx start --clean`
2. `dfx canister create icrc1` (gets id $A$)
3. `dfx canister create migration_orchestrator` (gets id $B$)
4. Install icrc1 with `migration_controller = $B$`
5. Install migration_orchestrator with `source_canister_id = $A$`
6. `dfx canister update-settings icrc1 --add-controller $B$` (so the orchestrator can call `install_code` on icrc1 later)
7. Generate test traffic + `dfx canister call migration_orchestrator execute_all`

For an SNS-driven mainnet migration the equivalent of step 6 is the SNS proposal that adds the orchestrator as a controller of the CLOWN ledger.

### Orchestrator candid surface

See [canisters/migration_orchestrator/migration_orchestrator.did](canisters/migration_orchestrator/migration_orchestrator.did). Highlights:

- `get_status() -> Status query` — readable by anyone. Returns current Phase + log.
- `get_snapshot_page(start, limit) -> [(Account, Nat)] query` — operator audit before allowing Installing.
- `execute_phase() -> (variant { Ok : Phase; Err : text })` — single-step state machine, controller-only.
- `execute_all() -> (variant { Ok : Status; Err : text })` — run all phases, controller-only.
- `abort_and_restore_source() -> (variant { Ok; Err : text })` — re-enable writes on source if migration is aborted *before* Installing.

The orchestrator caches its state across upgrades (`pre_upgrade` / `post_upgrade` use `ic_cdk::storage::stable_save/restore`), so its own wasm can be upgraded mid-migration without losing the snapshot.

## Secondary functions & logo (motoko → rust parity)

The only *user-visible* data that must survive the migration is the **logo**, and it does: the orchestrator captures `source.icrc1_metadata()` and forwards `icrc1:logo` (plus any non-standard keys) into the rust ledger's init `metadata`. The rehearse profile verifies the logo end to end (`11_verify_post_migration.mjs` asserts `icrc1:logo` is present after migration).

The rust `ic-icrc1-ledger` is a standards **superset** (ICRC-1/2/3/10/21/103/106). Parity for CLOWN's methods:

| Motoko CLOWN method | Rust ICRC-1 ledger | Verdict |
|---|---|---|
| `icrc1_metadata` (logo) | `icrc1_metadata` (logo via metadata) | ✅ carries over (handled) |
| `icrc1_*` (name/symbol/decimals/fee/balance/transfer/supply) | same | ✅ native |
| `get_transactions` | `get_transactions` | ✅ native |
| `get_transaction` (single) | `get_blocks` / `icrc3_get_blocks` (len 1) | ✅ equivalent |
| `get_archive`, `get_archive_stored_txs` | `icrc3_get_archives` | ✅ equivalent (different shape) |
| `get_total_tx` | `get_blocks → chain_length` / `icrc3_*` | ✅ derivable |
| `mint` / `burn` | `icrc1_transfer` from/to `minting_account` | ✅ standard mechanism (mint neutralized — see runbook) |
| `set_name/symbol/logo/fee/decimals/min_burn_amount/minting_account` | — (upgrade args / `change_*`) | ⚠️ no runtime setters — DAO changes these via SNS upgrade |
| `min_burn_amount` (query) | — | ⚠️ no equivalent (rust has no min-burn concept) |
| `deposit_cycles` | — (cycles via management canister) | ⚠️ method dropped, function still possible |

Rust **adds** ICRC-2 (allowances), ICRC-3 (blocks/certification), and ICRC-10/21/103/106. The custom admin setters are admin-only and replaced by SNS upgrade args.

If a frontend/integration hard-depends on a specific custom *query* (`get_total_tx`, `min_burn_amount`, …), there are two concrete ways to keep them — both built/specified in this repo:
- **Motoko target (works today):** the modernized CLOWN Motoko ledger serves every custom query natively. `make migration-parity-demo` deploys it filled with the real mainnet config (logo, fee `50_000`, `min_burn_amount` `10_000`, supply `99_934_223_321_996_828`) and prints each query returning real values. Trade-off: Motoko, not dfinity's ICRC-3 ledger.
- **Rust ledger patch:** [RUST_CUSTOM_QUERIES_PATCH.md](RUST_CUSTOM_QUERIES_PATCH.md) is the exact source patch (real `main.rs` accessors + candid + seed values) to re-add the queries to dfinity's official ledger, applied and built in their monorepo/CI.

Recommendation: accept the ICRC-3 equivalents unless a concrete consumer is found; if one is, pick the rust patch (to stay on dfinity's ledger) or the Motoko target (for full native parity).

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
