# CLOWN migration runbook (motoko ICRC-1 → rust ICRC-3)

The whole process, end to end, as it would run on mainnet via Sneed DAO / SNS —
and exactly what the local rehearsal (`make migration-rehearse`) validates.

The migration **preserves balances only** (every holder's spendable balance, the
token name/symbol/decimals/fee, and the logo). Transaction history before the
cut is not carried over — that is an accepted trade-off (per Frank/Sergei): the
modern rust ledger starts a fresh ICRC-3 block log, seeded with one mint per
holder.

Mainnet ledger: `iwv6l-6iaaa-aaaal-ajjjq-cai`.

---

## The sequence

### 0. Pre-flight
- Sneed DAO holds (or takes) sole control of the CLOWN ledger.
- Take a canister **snapshot** of the ledger as a hard rollback point.
- Measure the **holder count** (read-only walk of tx history). This decides the
  load path (see "Holder-count ceiling" below). For a meme token it is likely
  well within the single-shot limit.

### 1. SNS proposal #1 — upgrade the ledger to add migration endpoints
Upgrade the CLOWN ledger to the `migration-endpoints` build. Upgrade args set
`migration_controller = <orchestrator canister id>` AND
`migration_exporters = [<audit principal 1>, <audit principal 2>, …]` — a
small fixed list of principals authorized to export balances for the
independent cross-check in step 2.

This adds the migration endpoints + read-only gate, **preserving all balances
and the logo** (it's an in-place `--mode upgrade`, not a reinstall):
- `set_readonly(bool)` — **controller-only**; freezes `icrc1_transfer` / `burn`.
- `is_readonly()` / `get_migration_controller()` / `get_migration_exporters()`
  — public views.
- `list_balances(start, limit) -> ListBalancesPage` — **controller-OR-exporter
  gated**, server-clamped to 5 000 rows / page, returns
  `{ entries, total, next_offset }` so callers paginate off the explicit signal.
  Zero-balance entries filtered.
- `count_balances() -> nat` — controller-or-exporter gated. One-call holder
  visibility for the DAO + audit principals.

Nothing user-visible changes; CLOWN is still a normal ICRC-1 ledger.

> The read-only flag, controller, and exporters list live as **top-level
> stable vars**, not inside the token record, so this upgrade is
> stable-signature-safe. The rehearsal's step C gates exactly this upgrade.

### 2. Independent audit exports (cross-check the export mechanism BEFORE handing control)
Each audit principal (whose principal is in the proposal-#1 `migration_exporters`
list) independently calls `list_balances` / `count_balances` and dumps a sorted
hash + summed balance. The audits compare off-chain — same rows, same sum,
same sha256 ⇒ the export mechanism is sound. **This is the gate that runs
BEFORE the DAO hands control to the orchestrator** (`scripts/13a` + `13b`
mirror this step in the rehearsal).

### 3. SNS proposal #2 — add the orchestrator as a controller of the ledger
So the orchestrator can call `install_code` on the CLOWN canister in step 5.

### 4. Independent pre-execution snapshot (verification setup)
One or more audit principals re-export under the soon-to-be-frozen ledger so
they can compare to the migrated ledger in step 6.

### 5. Run the orchestrator (`execute_all`, callable by the DAO)
The orchestrator walks a state machine, observable any time via `get_status()`:

1. **SettingReadonly** — `set_readonly(true)` on the source. Transfers/burns
   now reject with `TemporarilyUnavailable`. icpswap and other pools can no
   longer move balances, so the snapshot is **atomic**.
2. **Snapshotting** — paginate `list_balances` (bounded per call via
   PAGES_PER_CALL, resumable via the persisted offset). Hard stop: the summed
   balances must equal the source's live `icrc1_total_supply`; a mismatch
   means the export missed holders or the ledger wasn't frozen — migration
   aborts. An optional operator checkpoint is a second hard stop.
3. **Installing** — `install_code(mode = reinstall)` on the **same canister
   id** with the patched dfinity rust `ic-icrc1-ledger` wasm and an init that
   carries: `initial_balances = []`, captured `token_name`/`symbol`/`decimals`/
   `transfer_fee`, the **logo** (`icrc1:logo` metadata), ICRC-2/3 feature flags,
   a **blackhole `minting_account`** (mint neutralized — see below), AND the
   three migration fields: `paused = Some(true)`, `migration_loader =
   Some(<orchestrator id>)`, `expected_total_supply = Some(<snapshot sum>)`.
   Because balances flow through `import_balances` afterwards (not
   `initial_balances`), the install message is just wasm + ~1 KB of config —
   the old ~15-20k holder ceiling no longer applies.
4. **Importing** — the orchestrator pages the snapshot to the new ledger's
   `import_balances` in batches of ≤ 4 500 entries, ≤ 4 batches per
   `execute_phase` call. Resumable on the persisted `batch_offset`. Each
   entry emits a real mint block via the ledger's standard
   `apply_transaction` path, so `total_supply == sum-of-mint-blocks` is true
   by construction (the ICRC-3 invariant).
5. **Finalizing** — single call to the new ledger's `finalize_migration`.
   Asserts `imported_so_far == expected_total_supply` (the supply-sandwich
   gate on the rust side), then sets the migration phase to `Locked`.
   **There is no API in the wasm that flips `Locked` back to `Loading`** —
   `import_balances` traps for the orchestrator (and for everyone) from
   this moment on.
6. **Verifying** — total supply matches the snapshot; ICRC-3 surface
   present; a sample of holder balances round-trips. (The ledger remains
   **paused** until proposal #3 unpauses it.)
7. **Done**.

### 6. Verification window
Audit principals compare the migrated ledger's balances to the snapshot they
pulled in step 4. The rehearsal does the exhaustive version of this
(`11_verify_post_migration.mjs`, every holder). The new ledger is paused
during this window — reads work, transfers don't — so the verifiers can
confirm the migration is correct without risking interim state drift.

### 7. SNS proposal #3 — unpause + return control
Two effects, ideally in one proposal:
1. Call `set_paused(false)` on the new rust ledger so `icrc1_transfer` /
   `icrc2_approve` / `icrc2_transfer_from` accept again.
2. Remove the orchestrator from the ledger's controllers; control is fully
   back with Sneed DAO. Same canister id, every balance intact, logo intact,
   now ICRC-1/2/3 compliant.

If anything in steps 1–5 misbehaved, the step-0 snapshot is the rollback path.

---

## Decisions baked in (and how to change them)

### The endpoints upgrade is classic→classic (EOP is not needed)
Proposal #1 ships the `migration-endpoints` build, which keeps the **same
classical persistence** the deployed ledger already uses (moc 0.10 / base 0.9.8)
and only adds `set_readonly` / `list_balances` / the read-only gate. So the
in-place upgrade is a same-format classic→classic upgrade — a normal, low-risk
Motoko upgrade with no irreversible step.

Enhanced orthogonal persistence (EOP, the modernized moc-0.16 build) is **not
needed**: the Motoko ledger is discarded the moment step 4c reinstalls the
canister as the rust ledger, so EOP's benefits (scalable upgrades, 64-bit heap)
never apply. The classic→EOP path was separately proven to work (it preserves
all state), but it is irreversible and requires compiling the upgrade wasm with
`--enhanced-orthogonal-persistence` to consent to the migration — avoidable
complexity for a throwaway ledger. If the DAO ever wants to keep and modernize
the Motoko ledger instead of migrating to rust, that flag is the requirement.

> The upgrade is delivered as a management-canister `install_code` (mode =
> upgrade) — which is exactly what an SNS ledger-upgrade proposal does. The
> rehearsal performs it the same way (`scripts/10d`), not via `dfx canister
> install` (whose Motoko compat check validates against project source, not the
> wasm being shipped).

### Minting is neutralized by default
The motoko CLOWN **hard-disables** minting: the `mint` method unconditionally
returns `"Unauthorized: Minting is not allowed"` for every caller. Verified
against mainnet this session — the deployed `minting_account` is
`t5kgr-44ker-fn3gq-uqqzo-mskle-2oqhl-dmxlo-25p4u-dbxdx-2c332-dae`, but that
principal is **admin-only** (it gates `set_name`/`set_logo`/`set_fee`/etc.); it
**cannot mint**, because the code disables minting regardless of caller. Supply
is fixed and only ever drops (fees are burned).

The rust ledger has no such disable — its `minting_account` can mint, and
**`minting_account` is NOT changeable after install** (the rust `UpgradeArgs`
has no such field). So the orchestrator installs the new ledger with
`minting_account` = a **blackhole principal** (`e3mmv-5qaaa-aaaah-aadma-cai` by
default) to keep total supply fixed, matching the original behaviour. Wiring the
mainnet `t5kgr-…` principal as the rust minting account would **grant mint power
CLOWN never had** — do not. If the DAO deliberately wants future mint capability,
set `NEW_MINTING_ACCOUNT` to the intended principal with that understood.

(Module-hash check, also this session: the deployed mainnet wasm
`0xadf0f33d…2322f` is **byte-identical** to our `main` build — confirming the
ledger runs joeyboeyy's published code and that our rehearsal rebuilds it
reproducibly.)

### Holder-count ceiling (the one real scaling limit)
Single-shot `install_code` ships the wasm + all balances in one ~2 MiB message
(safe to roughly 15–20k holders). Because `minting_account` is not
upgrade-changeable, the "install empty then mint in batches" workaround is a
**dead end** (mint authority would be stuck on the orchestrator). If CLOWN's
real holder count exceeds the single-shot ceiling, the migration needs a
**forked rust ledger with a chunked balance-import endpoint** (the phase-1
`import_blocks` idea, applied to balances). Measure the holder count in step 0
before committing to a path. The orchestrator hard-fails with guidance rather
than silently truncating.

### Block-index continuity via an archive bridge (optional)

The default migration starts the rust ledger's chain at index 0 — the legacy
motoko archive `tgok4-haaaa-aaaal-ajl2a-cai` keeps serving its 232 286 historical
txs as a separate read-only canister, but the new ledger's `icrc3_get_blocks(0,
...)` returns the post-migration mint blocks, not the historical ones.

To get **block-index continuity** instead — where `icrc3_get_blocks(K, L)` for
`K < N` transparently returns the historical txs — wire up the
`clown_archive_bridge` canister via the orchestrator's optional `bridge_*` init
fields. Then:

| index range | served by | hash chain |
|---|---|---|
| `[0, K-1]` (= 232 286 mainnet txs) | bridge forwards to `tgok4-…` | `phash = null` (no chain crypto across the bridge) |
| `[K, N-1]` (= ~1 405 mainnet txs) | bridge serves from baked-in unarchived buffer | `phash = null` |
| `[N, ∞)` (post-migration) | rust ledger local + its own auto-spawned archive | proper hash chain among themselves |

**Three permanent caveats** voters must understand if this path is chosen:

1. **Block `N` has `phash = null`.** The cryptographic chain restarts at index
   N. Verifiers that require an unbroken hash chain from index 0 see a
   discontinuity here. There is no fix — the motoko archive doesn't store
   ICRC-3-compatible hashes, so they cannot be reconstructed.
2. **Historical blocks `[0, N-1]` also have `phash = null`.** ICRC-3 clients
   walking back from a recent block can hash-verify down to index N; below N
   is unverifiable but at least readable.
3. **TWO new long-lived dependencies, both cycle-funded by the SNS.**
   - **The bridge canister** is a NEW canister introduced by this migration.
     The new rust ledger routes all `[0, N-1]` reads through it via the
     standard ICRC-3 `archived_blocks` callback. It also holds the SOLE copy
     of the live-buffer txs `[K, N-1]` (~1 405 mainnet txs that were in the
     source's in-memory state pre-reinstall — they are NOT in `tgok4-…`). If
     the bridge runs out of cycles, those ~1 405 txs are unrecoverable, and
     all `[0, N-1]` reads fail opaquely. 02b allocates 20 T at create-time
     (`BRIDGE_WITH_CYCLES`); proposal #3 must hand bridge controllership to
     the SNS so it can top up via `deposit_cycles` going forward. The bridge
     exposes a `wallet_receive` endpoint for community top-ups.
   - **The historical motoko archive `tgok4-haaaa-aaaal-ajl2a-cai`** stays
     alive read-only, serving `[0, K-1]` (~232 286 mainnet txs) to the
     bridge via composite query. The bridge re-fronts those reads to the
     new ledger. If `tgok4-…` drains, the bridge's `[0, K-1]` segment fails
     but the buffer segment `[K, N-1]` still works. SNS proposal #3 must
     retain `tgok4-…` as a controlled dependency.

### `icrc3_get_blocks` is a composite query (deliberate spec deviation)

The patched rust ledger declares `icrc3_get_blocks` as `composite_query`
instead of the strict-spec `query`. This was Frank's Discord-30/05-2026
proposal — when archives live on the same subnet as the ledger (the normal
case on the IC), the composite query lets the ledger walk
`archived_blocks` callbacks internally and return a flat response, so
clients need 1 ingress round trip instead of 1 + N (where N is the number
of archives the request straddles).

**Strict-spec clients still work**. The ledger preserves the
`archived_blocks` fallback for any range it couldn't inline — call
failures, responses that would push the aggregate over the 200-block cap,
or future cross-subnet archives where composite results are uncertified
all degrade to the spec contract. A client that walks `archived_blocks`
just sees an empty vec when everything was inlined for them; it walks
nothing and proceeds. A client that walks gets exactly what the spec
promises when the ledger couldn't inline.

**Hard limits**:
- `MAX_AGGREGATED_BLOCKS = 200` total inlined blocks per response (vs. the
  per-source 100 on the local-only path). Sized for the IC's 2 MiB reply
  ceiling with margin — ICRC-3 blocks are ~250 B each, so 200 × 250 B ≈
  50 KB. Spillover stays in `archived_blocks`.
- Composite-query methods **cannot** be called from inter-canister update
  calls. The orchestrator's `verify_phase` chain-length check uses the
  CLOWN-patched `get_total_tx() -> nat query` endpoint instead. External
  ingress callers (dfx, agents, wallets) are unaffected.

### Mandatory init knobs (orchestrator InitArgs / 02b env)

These must be correct BEFORE proposal execution — none can be changed after
`finalize_migration` locks the ledger.

| knob | min | rationale |
|---|---|---|
| `archive_options.cycles_for_archive_creation` | 4.5 T (rust ledger MIN floor) | the orchestrator's `install_phase` preflights this and hard-fails BEFORE the destructive `install_code` if below the floor; 02b's `ARCHIVE_CYCLES` defaults to 5 T to give a small margin |
| `target_init_template.minting_account` | blackhole (default `e3mmv-5qaaa-aaaah-aadma-cai`) | the rust ledger lets `minting_account` mint; mainnet CLOWN has no mint; minting_account is NOT changeable post-install |
| `BRIDGE_WITH_CYCLES` (02b env) | ≥ 10 T (default 20 T) | bridge has no income; freezes if drained; 20 T is multi-year supply at composite-query rates |
| `external_archives` | `[{bridge_id, 0, N-1}]` | spliced automatically by orchestrator when bridge configured; ranges MUST start at 0 + be contiguous |

### Mainnet figures — verify before proposal

Quoted figures in this runbook (`K = 232 286`, `N - K = 1 405`, total
`N = 233 691`) were measured at a single session in 2026-05; mainnet is
live, so re-verify minutes before submitting proposal #1:

```sh
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai get_total_tx
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai get_archive_stored_txs
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai get_archive
```

The orchestrator captures these atomically immediately after
`set_readonly(true)` succeeds, so the values it bakes into the bridge will
match whatever the source reports at the freeze moment — but the
provenance check above lets voters sanity-check the proposal's reasoning
about the live buffer size.

### Build determinism for SNS-voter reproducibility

The orchestrator wasm + bridge wasm are baked into the SNS proposal #2
payload. Voters need a deterministic recipe:

- **Rust ledger + orchestrator (cargo)**: `cargo build --release` is
  byte-deterministic on a pinned toolchain; the patch's `Cargo.lock` is
  committed. Voters reproducing should match SHA-256 of the gzipped wasm.
- **Bridge canister (moc 0.16)**: motoko's compiler is **not** fully
  byte-deterministic across the `mops` cache / random TempFile names.
  Reproduce by running `bash scripts/15_synthetic_history_rehearsal.sh`
  STEP 0 inside the **same dfx version** (`0.30.2` pinned), `mops` package
  set from this branch's `mops.toml`, and comparing the gzipped wasm
  sha256 to `vendor/clown_archive_bridge.wasm.gz`. Small differences may
  appear in non-load-bearing sections; voters should diff the `--idl` /
  candid surface as the authoritative check.

Implementation: the rust ledger gains an `external_archives : opt vec
ExternalArchiveEntry` init arg ([RUST_CUSTOM_QUERIES_PATCH.md](RUST_CUSTOM_QUERIES_PATCH.md))
and the orchestrator gains a `Bridging` phase between SettingReadonly and
Snapshotting that:

1. Reads `N = get_total_tx`, `K = get_archive_stored_txs`, `tgok4_id =
   get_archive` off the (now-frozen) source.
2. Pages `get_transactions(K, N-K)` in 1 000-tx chunks to gather the live
   buffer.
3. `install_code(Reinstall)` on a pre-allocated bridge canister with init
   `{legacy_archive_id = tgok4_id; archived_end = K-1; unarchived_buffer = …}`.
4. In the next phase (`Installing`), splices
   `external_archives = [{bridge_id, 0, N-1}]` into the rust ledger init args.

End-to-end validated locally by `scripts/15_synthetic_history_rehearsal.sh`
(2 500 mock-tgok4 txs + 500 baked buffer = N=3 000 cutoff, 60 holders, rust
archive trigger lowered to 50). The full ICRC-3 three-tier walk (bridge tier
+ rust auto-spawned archive tier + local tier in one response) passes; see
`out/post_migration_report.json` `.icrc3` after a run.

### Secondary functions
The rust ledger is a standards **superset** (ICRC-1/2/3/10/21/103/106). It keeps
`icrc1_metadata` (logo), `get_transactions`, and the ICRC-3 block/archive APIs.
It does **not** keep CLOWN's custom admin setters (`set_name`/`set_fee`/… —
replaced by SNS upgrade args) or `get_total_tx` / `min_burn_amount` (use the
ICRC-3 equivalents). If a frontend hard-depends on a specific custom query,
re-add it one of two ways: the **rust ledger patch** in
[RUST_CUSTOM_QUERIES_PATCH.md](RUST_CUSTOM_QUERIES_PATCH.md) (stay on dfinity's
ledger; build in their CI), or the **Motoko target** (`make migration-parity-demo`),
whose modernized CLOWN ledger serves every custom query natively — demoed filled
with the real mainnet values.

---

## What the rehearsal proves (`make migration-rehearse`)

| Step | Script | What it validates |
|---|---|---|
| A | `08_build_original.sh` | builds the genuine `main`-branch wasm (moc 0.10, classic) |
| A2 | `08_build_original.sh` `BUILD_BRANCH=migration-endpoints` | builds the classic endpoints wasm (moc 0.10) — the proposal-#1 wasm; includes multi-exporter + ListBalancesPage + count_balances |
| B | `09_seed_original.sh` + `09b_distribute.mjs` | deploys the original, loads txs via plain transfers (no mint) |
| C | `10_upgrade_in_place.sh` (→ `10d` `install_code`) + `10b_verify_upgrade.mjs` | **classic→classic in-place upgrade preserves every balance + supply + logo; new endpoints + exporter list live** (HARD GATE) |
| C2 | `13a_export_balances.mjs` × 2 + `13b_cross_check_exports.mjs` | independent audit principals each paginate `list_balances`; byte-identical exports (rows + sum + sha256 + count_balances) ⇒ export mechanism sound |
| D | `02b` + `07` + `11_verify_post_migration.mjs` | orchestrated install (paused + empty + loader = orch + expected_supply) → chunked `import_balances` → `finalize_migration` (Loading → Locked) → full per-holder verify; then simulate proposal #3 by `set_paused(false)` + verifying a transfer succeeds. Also asserts: post-finalize `import_balances` traps and pre-unpause transfers reject with `TemporarilyUnavailable` |

If the step-C upgrade gate fails, the rehearsal stops there (by design) — see
`out/upgrade_report.json`.

### Last rehearsal result — ✅ PASS (multi-exporter + paused + chunked import)

A full clean `make migration-rehearse` (profile: 60 holders seeded from genesis,
120 transfers) passed every gate on a local dfx 0.30 replica:

- **Step B** — original `main` wasm installed; 60/60 holders funded; 61 non-zero
  holders; logo present.
- **Step C (HARD GATE)** — classic→classic `install_code` upgrade to the
  `migration-endpoints` build (now with multi-exporter + smarter `list_balances`
  + `count_balances`). `out/upgrade_report.json`: `state_preserved: true` —
  supply, all 61 balances, and the logo preserved; new endpoints live;
  `migration_exporters` list visible to SNS voters. Zero mismatches.
- **Step C2** — alice and bob (both in the proposal-#1 `migration_exporters`)
  independently exported via `13a`; `13b` confirmed **byte-identical**
  snapshots (same rows, sum, sha256, count_balances). Export mechanism sound.
- **Step D** — orchestrator: install (paused + empty + loader = orch +
  expected_supply) → chunked `import_balances` → `finalize_migration` (Loading
  → Locked) → verify. `[orchestrator] PASS holders=61 snapshot_supply ==
  new_supply`.
- **Step 11 (post-migration)** — every check green:
  `balances=true supply=true logo=true icrc3=true paused=true locked=true
   import_locked=true pause_rejects=true unpause=true xfer_ok=true holders=61
   mismatches=0`. That covers the negatives too: post-`finalize_migration`
   `import_balances(...)` traps; pre-unpause `icrc1_transfer` returns
   `TemporarilyUnavailable`; SNS-proposal-#3-simulated `set_paused(false)`
   succeeds; a post-unpause transfer succeeds.

The two independent supply stop-gates (snapshot `summed == live supply` on the
motoko side, `imported_so_far == expected_total_supply` on the rust side at
`finalize_migration`) both held. Re-run any time with
`make migration-clean && make migration-rehearse`.

### Block-index continuity rehearsal — ✅ PASS (synthetic 3 000-tx history + three-tier walk)

A `bash scripts/15_synthetic_history_rehearsal.sh` run (profile: 2 500 mock-tgok4 +
500 baked buffer = N=3 000, 60 holders, rust ledger `trigger_threshold=50`,
`ARCHIVE_CYCLES=5T`) drove the full pipeline through `Bridging` and verified:

- **Orchestrator** — `Idle → SettingReadonly → Bridging → Snapshotting →
  Installing → Importing → Finalizing → Verifying → Done`. `verify_phase`
  asserted `icrc3_get_blocks.log_length = N + holders = 3060`.
- **Bridge tier** — `icrc3_get_blocks([{start=0, length=5}])` returned 5
  historical blocks via the bridge's `archived_blocks` callback. Each block:
  `phash` absent, `btype ∈ {"1mint", "1burn", "1xfer"}`, `id ∈ [0, 4]`.
- **Rust auto-spawned archive** — `icrc3_get_archives` listed **two**
  archives: the bridge at `[0, 2999]` and a rust-spawned node at `[3000,
  3049]`. The post-unpause transfer triggered `archive_blocks` which spawned
  the new node (bridge's `remaining_capacity() = 0` made it
  "full", so the rust ledger created a fresh node for the post-N blocks).
- **Three-tier walk** — `icrc3_get_blocks([{start=2998, length=53}])` returned
  53 contiguous block ids `[2998..3050]` in a **single composite-query
  response** (Frank's proposal): the rust ledger walked the bridge tier
  `[2998, 2999]` AND the rust-spawned archive tier `[3000, 3049]` internally,
  inlining all 53 blocks. `walk_archived_callbacks: 0` — the client made zero
  callback walks. (Pre-composite the same walk took 1 + 2 = 3 ingress
  round trips; now it's 1.)
- **ICRC-2 smoke** — alice `icrc2_approve(default, 5_000)` succeeded; the
  follow-up `icrc2_allowance` read back `5_000` for `(alice, default)`,
  confirming the full ICRC-2 surface works post-migration.

All 23 verifier checks green: `balances supply logo icrc3 paused locked
import_locked pause_rejects unpause xfer_ok icrc2_approve_ok
icrc2_allowance_matches icrc3_first5_via_bridge icrc3_first5_phash_null
icrc3_first5_btypes_valid icrc3_archives_lists_bridge icrc3_bridge_starts_at_0
icrc3_three_tiers_present icrc3_response_fully_inlined
icrc3_three_tier_contiguous icrc3_three_tier_straddles
icrc3_walk_touches_local`.

Source-of-truth report: `out/post_migration_report.json` (post a `bash scripts/15_synthetic_history_rehearsal.sh` run).
