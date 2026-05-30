# Adding CLOWN's custom queries + migration setup to the dfinity rust ICRC ledger

This is the rust-side half of the migration-fork work. It re-adds the CLOWN
motoko ledger's non-standard **query** methods so the migrated canister keeps
API parity (not just the ICRC-1/2/3 surface), AND adds the **migration setup**
surface the orchestrator drives: a transfer-class pause + a one-shot chunked
balance-import path + a one-way `Loading → Locked` phase.

Two slices in the same patch:

1. **Custom queries** (parity with the legacy motoko ledger):
   `get_total_tx`, `get_archive_stored_txs`, `get_archive`, `min_burn_amount`,
   `get_transaction(i)` returning the legacy `ClownTransaction` shape.

2. **Migration setup**:
   - `import_balances(vec record { Account; nat }) -> Result<(), text>`: chunked
     load. Gated by **both** caller (= stored `migration_loader`) **and**
     `migration_phase == Loading`. Reuses the ledger's existing
     `apply_transaction` Mint path so each entry emits a real mint block and
     `total_supply == sum-of-mint-blocks` holds by construction (ICRC-3
     invariant). MAX_IMPORT_BATCH = 5 000 entries per call (defence in depth).
   - `finalize_migration() -> Result<(), text>`: asserts
     `imported_so_far == expected_total_supply` (if the orchestrator declared
     one at install) and flips `migration_phase` to `Locked`. **No method in
     this canister flips it back to Loading** — `import_balances` traps
     forever after.
   - `set_paused(bool)` (controller-only), `is_paused() query`,
     `migration_phase() query`. The pause check gates `icrc1_transfer`,
     `icrc2_approve`, `icrc2_transfer_from` with `TemporarilyUnavailable`.
   - Three new InitArgs fields drive all of the above:
     `paused : opt bool` (None ⇒ false), `migration_loader : opt principal`
     (None ⇒ phase boots already `Locked` — stock behaviour),
     `expected_total_supply : opt nat`.

## Apply (the actual patch artifact)

The diff is committed as **[`clown_custom_queries.patch`](clown_custom_queries.patch)**
in this repo. It modifies four source files + one binary:

```
rs/ledger_suite/icrc1/ledger/src/main.rs               (custom queries, pause, migration setup, set_paused-while-Loading guard, import_balances atomic trap)
rs/ledger_suite/icrc1/ledger/ledger.did                (candid additions)
rs/ledger_suite/icrc1/ledger/src/lib.rs                (ExternalArchiveEntry, InitArgs.external_archives, from_init_args pre-seed splice)
rs/ledger_suite/common/ledger_canister_core/src/archive.rs  (three Archive fields → pub, so the ledger can pre-seed)
rs/ledger_suite/icrc1/wasm/ic-icrc1-archive.wasm.gz    (BINARY — the embedded archive wasm)
```

To apply, in a `dfinity/ic` checkout at the pinned release
(`ledger-suite-icrc-2026-03-09`):

```sh
git -C /path/to/dfinity-ic checkout ledger-suite-icrc-2026-03-09
git -C /path/to/dfinity-ic apply --binary /path/to/clown-token/clown_custom_queries.patch

# CRITICAL — rebuild the archive canister wasm FIRST and re-embed it.
# The upstream canned archive at the pinned tag does NOT export
# icrc3_get_blocks. When the rust ledger spawns a fresh archive node
# post-migration (driven by the bridge's remaining_capacity=0 stub), that
# node would lack icrc3_get_blocks → the three-tier walk breaks silently
# for indices [N, N+spawned-1]. The `--binary` flag above replays the
# committed re-embed, but if you regenerate the binary, run:
bazel build //rs/ledger_suite/icrc1/archive:archive_canister
# or equivalently:
cargo build --release --target wasm32-unknown-unknown -p ic-icrc1-archive
# then shrink + repack:
WASM=target/wasm32-unknown-unknown/release/ic-icrc1-archive.wasm
ic-wasm "$WASM" -o "$WASM.shrink" shrink
ic-wasm "$WASM.shrink" -o "$WASM.final" metadata candid:service -v public \
  -f rs/ledger_suite/icrc1/archive/archive.did
gzip -9c "$WASM.final" > rs/ledger_suite/icrc1/wasm/ic-icrc1-archive.wasm.gz

# Now build the u64 ledger variant. The ledger's build.rs embeds the wasm
# we just refreshed via include_bytes!.
bazel build //rs/ledger_suite/icrc1/ledger:ledger_canister
# the resulting wasm is the new vendor/icrc1-ledger-official.wasm.gz for the
# migration (scripts/00_fetch_rust_ledger.sh replaced by this build artifact).
```

**Important**: `git apply` without `--binary` will silently skip the binary
diff for the archive wasm. If you see a "Binary files differ" line in the
patch output but no error, the embedded archive wasm DID NOT get replaced;
re-run with `--binary` or rebuild the archive wasm as above.

The patch was generated against the released sources fetched this session (the
real `main.rs` accessors — `Access::with_ledger`, `ledger.blockchain()`,
`get_transactions` — not stand‑in code), passes `git apply --check` cleanly,
**and compiles**: a `cargo check --target wasm32-unknown-unknown -p
ic-icrc1-ledger` inside a shallow `dfinity/ic` checkout at this tag finishes in
~1 min with zero errors and zero warnings on the additions:

```
Compiling ic-icrc1-ledger v0.9.0 (/tmp/dfinity-ic/rs/ledger_suite/icrc1/ledger)
…
Finished `dev` profile [unoptimized + debuginfo] target(s) in 1m 02s
```

`libic_icrc1_ledger-*.rmeta` is produced under `target/wasm32-unknown-unknown/debug/deps/`.

A **release build** (`cargo build --release --target wasm32-unknown-unknown -p
ic-icrc1-ledger`) likewise succeeds in ~13 s on a warm crate cache and yields
`ic-icrc1-ledger.wasm`, which `ic-wasm shrink` + `gzip -9` reduces to **836 KB**
(vs the upstream release's 668 KB; +25 % for the added queries + migration
setup).

That patched wasm was then **dropped into `vendor/icrc1-ledger-official.wasm.gz`
and the full `make migration-rehearse` re-run end to end** with the new
multi-exporter + paused + chunked-import flow:

```
[upgrade]    PASS supply=true balances=true logo=true readonly=true controller=true exporters=true mismatches=0
[cross-check] PASS — all 2 exports agree (rows + sum + sha256 + count_balances)
[orchestrator] PASS holders=61 snapshot_supply=999999999994200000 new_supply=999999999994200000
[post-migration] PASS balances=true supply=true logo=true icrc3=true
                paused=true locked=true import_locked=true pause_rejects=true
                unpause=true xfer_ok=true holders=61 mismatches=0
```

So the patched ledger:

1. Boots into `migration_phase = Loading`, `paused = true`, `migration_loader =
   orchestrator` (verified by `is_paused()` and `migration_phase()`).
2. Accepts `import_balances` from the loader during Loading; rejects every
   other caller; rejects oversize batches.
3. Locks via `finalize_migration` (asserts `imported_so_far ==
   expected_total_supply`). Subsequent `import_balances` returns `Err`.
4. Rejects transfers with `TemporarilyUnavailable` while paused; serves
   `icrc1_balance_of`/`icrc1_metadata`/the ICRC-3 surface throughout.
5. Accepts a controller `set_paused(false)` (the SNS proposal-#3 simulator),
   after which a normal `icrc1_transfer` succeeds.
6. Serves all custom queries (`get_total_tx`, `min_burn_amount`,
   `get_archive_stored_txs`, `get_archive`, `get_transaction(i)`) with live
   values.

The vendored wasm in this repo is restored to the official one afterward; this
patch + the validation above is the artifact for the team's CI to build the
production wasm.

## Block-index continuity additions (`external_archives`)

For migrations that want the new ledger's `icrc3_get_blocks(K, L)` to keep
returning historical txs for `K < N`, the patch additionally:

1. Exposes three fields on `Archive` as `pub`
   (`rs/ledger_suite/common/ledger_canister_core/src/archive.rs`): `nodes`,
   `nodes_block_ranges`, `num_archived_blocks`. Without this, the ledger
   crate can't reach in to pre-seed the registry.
2. Adds `ExternalArchiveEntry { canister_id : principal; start : nat64; end :
   nat64 }` and `InitArgs.external_archives : opt vec ExternalArchiveEntry`
   in `rs/ledger_suite/icrc1/ledger/src/lib.rs` + `ledger.did`. The
   orchestrator passes a single entry covering `[0, N-1]` pointing at the
   `clown_archive_bridge` canister.
3. In `from_init_args`, after the Ledger struct is constructed and before
   `initial_balances` is applied, validates ranges (must start at 0, be
   contiguous, non-empty), pushes them into `archive.nodes` /
   `archive.nodes_block_ranges`, and sets BOTH `archive.num_archived_blocks`
   AND `blockchain.num_archived_blocks` to the cutoff. (The latter is
   critical — `Blockchain::chain_length()` reads its own counter, not the
   Archive's, so without bumping blockchain.num_archived_blocks the first
   imported mint lands at index 0 instead of N.)
4. `last_hash` is left at `None`, so the first locally-written block (e.g.
   the first `import_balances` mint) gets index N and serves as the
   cryptographic genesis of the new chain — documented in
   [MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md).

The pre-seeded archive id MUST implement `remaining_capacity : () -> nat64
query` returning 0 (the rust ledger calls this on the LAST archive node to
decide whether to reuse or spawn a fresh archive — returning 0 tells it
"this one is full, spawn a new one for post-N blocks"). It does NOT need to
implement `append_blocks` — the rust ledger never tries to write to the
external archive, only the dynamically-spawned ones.

## ICRC-3 composite-query aggregation

Frank's Discord-30/05-2026 proposal: convert `icrc3_get_blocks` from `query`
to `composite_query` so the ledger walks `archived_blocks` callbacks itself.
Clients get a single ingress round trip instead of 1 + N.

Changes (2 line edits + ~70 lines of aggregator):

1. **`rs/ledger_suite/icrc1/ledger/src/main.rs`**: change `#[query]` →
   `#[query(composite = true)]`, make `async`, replace the body with a
   hybrid aggregator:
   - Synchronously compute the local + per-archive split via the existing
     `Access::with_ledger(|ledger| ledger.icrc3_get_blocks(args))`.
   - For each `ArchivedBlocks` entry, `ic_cdk::api::call::call(callback.canister_id,
     &callback.method, (entry.args,))` to inline the result.
   - Cap total inlined blocks at `MAX_AGGREGATED_BLOCKS = 200` (vs. the
     existing per-source cap of 100). Over-budget entries stay in
     `archived_blocks` for client-side walking.
   - On call error: leave the entry in `archived_blocks`. Don't trap the
     whole request.

2. **`rs/ledger_suite/icrc1/ledger/ledger.did`**: change the service entry
   for `icrc3_get_blocks` from `query` to `composite_query`. The
   `archived_blocks.callback` Func type still references `query` (it points
   at archives, which remain plain queries — the bridge happens to be
   composite-query internally but is callable via the query path).

**Strict-spec clients keep working**. The `archived_blocks` field is still
returned, just empty when everything fit inline. Clients that walk it get
exactly the spec contract — they just have nothing to walk in the happy
path.

**Hard constraint**: `composite_query` methods cannot be called from
inter-canister update calls. Anyone calling the patched ledger from an
update context (e.g., another canister's `#[update]` handler) must use the
CLOWN-patched `get_total_tx() -> nat query` instead, or any of the
standard ICRC-1/2/3 plain-query endpoints. External ingress callers (dfx,
`@dfinity/agent`, ic-agent, wallets) are unaffected.

## Why this is a patch, not a prebuilt wasm in this repo

The official ledger is **not buildable in this project's environment.** Its
`Cargo.toml` (`rs/ledger_suite/icrc1/ledger/Cargo.toml`, release
`ledger-suite-icrc-2026-03-09`) has **45 `path = "../../.."` / `workspace = true`
dependencies** that resolve only inside a full `dfinity/ic` monorepo checkout,
built with their bazel/cargo workspace — e.g.:

```
ic-base-types     = { path = "../../../types/base_types" }
ic-icrc1          = { path = ".." }
ic-ledger-core    = { path = "../../common/ledger_core" }
icrc-ledger-types = { path = "../../../../packages/icrc-ledger-types" }
candid            = { workspace = true }
```

Our own rust canister (`canisters/migration_orchestrator/`) builds here only
because it uses 6 crates.io deps. So apply this patch in a `dfinity/ic` checkout
and build with their toolchain (bazel target
`//rs/ledger_suite/icrc1/ledger:ledger_canister` — the u64 variant). The
migration orchestrator installs whatever wasm you hand it, so a forked ledger
wasm drops straight into the existing flow (`02b`/`07`).

All edits are in **`rs/ledger_suite/icrc1/ledger/src/main.rs`** and the candid
**`ledger.did`**. Accessor names below are taken from the release source.

## 1. Candid additions (`ledger.did`)

```candid
type ClownTransaction = record {
  kind : text;            // "TRANSFER" | "MINT" | "BURN"
  index : nat;
  timestamp : nat64;
  mint : opt record { to : Account; amount : nat; memo : opt blob; created_at_time : opt nat64 };
  burn : opt record { from : Account; amount : nat; memo : opt blob; created_at_time : opt nat64 };
  transfer : opt record { from : Account; to : Account; amount : nat; fee : opt nat; memo : opt blob; created_at_time : opt nat64 };
};

service : {
  // ... existing methods ...
  get_total_tx : () -> (nat) query;
  get_archive_stored_txs : () -> (nat) query;
  get_archive : () -> (opt principal) query;
  min_burn_amount : () -> (nat) query;
  get_transaction : (nat) -> (opt ClownTransaction) query;
}
```

## 2. Ready-to-paste handlers (confirmed accessors)

These three use accessors already present in `main.rs`
(`Access::with_ledger`, `ledger.blockchain()` with `num_archived_blocks` field +
`num_unarchived_blocks()` method, and the `archive` handle that `archives()`
reads at line ~725):

```rust
use candid::Nat;

/// CLOWN get_total_tx == full chain length (archived + unarchived blocks).
/// Mirrors the metric main.rs already computes for ledger_blocks (line ~357).
#[query]
fn get_total_tx() -> Nat {
    Access::with_ledger(|ledger| {
        let b = ledger.blockchain();
        Nat::from(b.num_archived_blocks.saturating_add(b.num_unarchived_blocks()))
    })
}

/// CLOWN get_archive_stored_txs == blocks already moved into archive nodes.
#[query]
fn get_archive_stored_txs() -> Nat {
    Access::with_ledger(|ledger| Nat::from(ledger.blockchain().num_archived_blocks))
}

/// CLOWN get_archive == the (first) archive canister id, if one has spawned.
/// `archives()` already reads `ledger.blockchain().archive`; reuse that handle.
#[query]
fn get_archive() -> Option<Principal> {
    Access::with_ledger(|ledger| {
        ledger.blockchain().archive
            .read().ok()
            .and_then(|a| a.nodes().first().copied())
    })
}
```

> Verify `.nodes()` against the release's `Archive` type — `archives()` in the
> same file iterates the archive nodes to build `Vec<ArchiveInfo>`, so the
> identical iteration yields the principals; take the first.

## 3. `min_burn_amount` — no native concept, so store it

The rust ledger has no minimum-burn rule (it only enforces that a burn ≥ the
fee / leaves no dust). CLOWN's value is a **fixed `10_000`**. Two options:

- **Constant (simplest, faithful to today's mainnet):**
  ```rust
  #[query]
  fn min_burn_amount() -> Nat { Nat::from(10_000u64) }
  ```
- **Configurable (if the DAO may change it):** add `min_burn_amount: Option<Nat>`
  to the ledger's `InitArgs`/`UpgradeArgs`, store it in the ledger struct
  (persisted via the existing stable layout), default `10_000`, and return it.
  This matches how CLOWN exposed `set_min_burn_amount`.

## 4. `get_transaction(i)` — map a block to the CLOWN shape

The rust ledger serves blocks via `icrc3_get_blocks` / `get_blocks`. Reuse that
read path, then convert the block at index `i` into `ClownTransaction`:

```rust
#[query]
fn get_transaction(i: Nat) -> Option<ClownTransaction> {
    let idx: u64 = i.0.try_into().ok()?;
    // Pull the single block via the same accessor get_blocks/icrc3_get_blocks use
    // (Access::with_ledger(|l| l.blockchain()...) for local blocks; archived
    // blocks require the async archive fetch — get_transaction may therefore need
    // to be an update if i is in the archived range, exactly like CLOWN's is).
    let block = read_local_block(idx)?;        // decode candid block
    Some(clown_tx_from_block(idx, block))      // map Mint/Burn/Transfer + timestamp
}
```

`clown_tx_from_block` sets `kind` to `"MINT"|"BURN"|"TRANSFER"`, copies
`amount/from/to/fee/memo/created_at_time`, and uses the block timestamp. Note
CLOWN's `get_transaction` is an **update** (it may reach into the archive); keep
that if `i` can exceed the live window, or restrict the query form to
unarchived indices and direct archived reads to `icrc3_get_blocks`.

## 5. Real seed values (match mainnet `iwv6l-6iaaa-aaaal-ajjjq-cai`)

Read live this session — bake these into the migration init so the new ledger
matches mainnet:

| Field | Value |
|---|---|
| name | `Insane Clown Protocol` |
| symbol | `CLOWN` |
| decimals | `8` |
| fee | `50_000` |
| min_burn_amount | `10_000` |
| logo (`icrc1:logo`) | `clown-logo.jpg`, 90 839 bytes, sha256 `618bf360…` (byte-identical to mainnet; carried by `02b`) |
| total_supply | `99_934_223_321_996_828` (drifts with burns) |
| minting_account | **leave neutralized (blackhole).** Mainnet's is `t5kgr-…-dae`, but the motoko `mint` is hard-disabled in code, so that principal can't mint. The rust ledger has no such disable — setting it as `minting_account` would grant mint power CLOWN never had. |

## 6. After building

`get_total_tx` / `get_archive_stored_txs` / `get_archive` are live the moment the
forked ledger boots seeded; `min_burn_amount` returns the stored constant;
`get_transaction` reads back blocks the new ledger writes. The
`scripts/12_motoko_parity_demo.sh` output is the reference for what these should
return.
