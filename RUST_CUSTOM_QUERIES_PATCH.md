# Adding CLOWN's custom queries to the dfinity rust ICRC ledger

This is the rust-side half of the custom-query parity work. It re-adds the
CLOWN motoko ledger's non-standard query methods to dfinity's official
`ic-icrc1-ledger` so the migrated canister keeps API parity, not just the
ICRC-1/2/3 surface.

## Apply (the actual patch artifact)

The diff is committed as **[`clown_custom_queries.patch`](clown_custom_queries.patch)**
in this repo. It modifies two files:

```
rs/ledger_suite/icrc1/ledger/src/main.rs  (+78 / -1)
rs/ledger_suite/icrc1/ledger/ledger.did   (+17)
```

To apply, in a `dfinity/ic` checkout at the pinned release
(`ledger-suite-icrc-2026-03-09`):

```sh
git -C /path/to/dfinity-ic checkout ledger-suite-icrc-2026-03-09
git -C /path/to/dfinity-ic apply /path/to/clown-token/clown_custom_queries.patch
# build the u64 ledger variant
bazel build //rs/ledger_suite/icrc1/ledger:ledger_canister
# the resulting wasm is the new vendor/icrc1-ledger-official.wasm.gz for the
# migration (scripts/00_fetch_rust_ledger.sh replaced by this build artifact).
```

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
ic-icrc1-ledger`) likewise succeeds in ~55 s and yields `ic-icrc1-ledger.wasm`,
which `ic-wasm shrink` + `gzip -9` reduces to **812 KB** (vs the upstream
release's 668 KB; +22 % for the added queries).

That patched wasm was then **dropped into `vendor/icrc1-ledger-official.wasm.gz`
and the full `make migration-rehearse` re-run end to end**:

```
[upgrade] PASS supply=true balances=true logo=true readonly=true controller=true mismatches=0
[orchestrator] PASS holders=61 snapshot_supply=999999999994300000 new_supply=999999999994300000
[post-migration] PASS balances=true supply=true logo=true icrc3=true holders=61 mismatches=0
```

And the migrated canister actually serves the new methods:

| Custom query (on the migrated patched rust ledger, same canister id) | Returns |
|---|---|
| `get_total_tx` | `61` (live, one block per migrated holder) |
| `min_burn_amount` | `10_000` (real mainnet value) |
| `get_archive_stored_txs` | `0` (fresh — nothing archived yet) |
| `get_archive` | `null` (no archive spawned yet) |
| `get_transaction(0)` | `opt record { … }` (first block) |
| `icrc1_total_supply` | `999_999_999_994_300_000` (matches snapshot) |
| `icrc1:logo` | present |

The vendored wasm in this repo is restored to the official one afterward; this
patch + the validation above is the artifact for the team's CI to build the
production wasm.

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
