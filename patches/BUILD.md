# Building the patched rust icrc-ledger (Path C)

## What this patch does

Adds three things to `rs/ledger_suite/icrc1/ledger` from `dfinity/ic`:

1. `InitArgs.import_mode: Option<bool>` — when set, the ledger boots in a "draining" state.
2. `InitArgs.import_controller: Option<Principal>` — only this principal may call the new endpoints.
3. Two new update endpoints:
   - `import_blocks(blocks: Vec<EncodedBlock>) -> Result<u64, String>` — append blocks to the chain, recompute hashes, mutate balances.
   - `finalize_import() -> Result<(), String>` — flip `import_mode = false`, ledger is now live.

While `import_mode == true`:

- `icrc1_transfer`, `icrc2_approve`, `icrc2_transfer_from`, `transfer`, `transfer_from`, etc. must return `Err::TemporarilyUnavailable` (or analogous variant).
- Query endpoints stay open so verification scripts can read state mid-import.

## Why the original block hashes are not preserved

`rs/ledger_suite/common/ledger_core/src/block.rs` documents that `EncodedBlock` is allowed to be lossy and that `Block::encode()` is not idempotent across versions. The hash chain is therefore reconstructed during import: each call to `Blockchain::add_block` recomputes `last_hash` from the freshly-encoded block. Consequence: original tx **operations, indices, timestamps, and memos are preserved**; original block **hashes are not**. This is acceptable because the original ledger's historical blocks were never user-visible by hash anyway.

## How to author and build

This patch is non-trivial Rust work (~150–300 LoC). It is documented here as a design spec; the actual `.patch` file should be authored against a sparse checkout of `dfinity/ic` at the same release tag fetched by `scripts/00_fetch_rust_ledger.sh` (`release-2026-05-07_04-27-base`).

### 1. Sparse-checkout the source

```bash
RELEASE="release-2026-05-07_04-27-base"
git clone --filter=blob:none --no-checkout -b "$RELEASE" \
  https://github.com/dfinity/ic vendor/dfinity-ic
cd vendor/dfinity-ic
git sparse-checkout init --cone
git sparse-checkout set rs/ledger_suite rs/rust_canisters rs/types rs/crypto/getrandom_for_wasm_unknown \
  Cargo.toml Cargo.lock rust-toolchain.toml
git checkout "$RELEASE"
```

The exact set of paths depends on the icrc-ledger's transitive deps; expect to add a few more after the first build attempt fails.

### 2. Apply the changes

Edit four files (paths relative to `vendor/dfinity-ic`):

| File | Change |
|---|---|
| `rs/ledger_suite/icrc1/ledger/ledger.did` | Add `import_mode`, `import_controller` fields to `InitArgs`; declare `import_blocks` and `finalize_import` services. |
| `rs/ledger_suite/icrc1/ledger/src/lib.rs` | Extend `InitArgs` struct + `from_init_args`; add `import_mode: bool`, `import_controller: Principal` stable fields; gate `apply_transaction` (and `icrc2_*` analogues) on `!import_mode`. |
| `rs/ledger_suite/icrc1/ledger/src/main.rs` | Implement `#[update] fn import_blocks(...)` and `#[update] fn finalize_import()`. |
| `rs/ledger_suite/icrc1/ledger/Cargo.toml` | No changes expected (no new deps). |

#### Sketch of `import_blocks`

```rust
#[update]
fn import_blocks(blocks: Vec<EncodedBlock>) -> Result<u64, String> {
    Access::with_ledger_mut(|ledger| {
        let caller = ic_cdk::caller();
        let import_controller = ledger.import_controller
            .ok_or_else(|| "import not configured".to_string())?;
        if caller != import_controller {
            return Err("unauthorized".to_string());
        }
        if !ledger.import_mode {
            return Err("not in import mode".to_string());
        }

        for encoded in blocks {
            let block = Block::decode(encoded.clone())
                .map_err(|e| format!("decode error: {e}"))?;
            let parent_hash = ledger.blockchain().last_hash;
            // Validate parent_hash if caller sent one; else accept the chain we have.
            if let Some(provided_parent) = block.parent_hash() {
                if Some(provided_parent) != parent_hash && parent_hash.is_some() {
                    return Err(format!(
                        "parent_hash mismatch at height {}",
                        ledger.blockchain().chain_length(),
                    ));
                }
            }
            // Mutate balances. The Block exposes its embedded Transaction; replay against state.
            block.transaction.apply(ledger, block.timestamp, block.effective_fee.unwrap_or(0))
                .map_err(|e| format!("apply tx: {e:?}"))?;
            // Append (recomputes hash).
            ledger.blockchain_mut().add_block(block)
                .map_err(|e| format!("add_block: {e:?}"))?;
        }

        Ok(ledger.blockchain().chain_length())
    })
}

#[update]
fn finalize_import() -> Result<(), String> {
    Access::with_ledger_mut(|ledger| {
        let caller = ic_cdk::caller();
        let import_controller = ledger.import_controller
            .ok_or_else(|| "import not configured".to_string())?;
        if caller != import_controller { return Err("unauthorized".to_string()); }
        if !ledger.import_mode { return Err("already finalized".to_string()); }
        ledger.import_mode = false;
        ic_cdk::println!("[import] finalized at height {}", ledger.blockchain().chain_length());
        Ok(())
    })
}
```

Adjust the field accessors to match the version you sparse-checkout — names like `Access::with_ledger_mut` and `Block::decode` track dfinity/ic conventions but may differ.

### 3. Build

```bash
cd vendor/dfinity-ic
# Bazel is the canonical builder. Use the dev container if available:
bazel build //rs/ledger_suite/icrc1/ledger:ledger_canister
# Or fall back to cargo with the right toolchain:
rustup toolchain install $(cat rust-toolchain.toml | grep channel | cut -d'"' -f2)
cargo build --release --target wasm32-unknown-unknown -p ic-icrc1-ledger
```

Output: `target/wasm32-unknown-unknown/release/ic_icrc1_ledger.wasm`. Shrink + gzip:

```bash
ic-wasm target/wasm32-unknown-unknown/release/ic_icrc1_ledger.wasm \
        -o ../icrc1-ledger-patched.wasm shrink
gzip -fk ../icrc1-ledger-patched.wasm
cp rs/ledger_suite/icrc1/ledger/ledger.did ../ledger-patched.did
```

### 4. Reproducibility

The simplest way to make this reproducible is to commit:
- `patches/icrc1-ledger-import-blocks.patch` (the actual diff against the pinned release tag).
- `vendor/icrc1-ledger-patched.wasm.gz` and `vendor/ledger-patched.did` (the build outputs).
- A `Dockerfile` or `flake.nix` that reproduces the build environment.

Out of scope for the initial test suite — defer until Path C is moving toward production.
