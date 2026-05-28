# Verifying the CLOWN migration-endpoints wasm

This is a step-by-step independent verifier guide for the SNS proposal #1
upgrade wasm of canister `iwv6l-6iaaa-aaaal-ajjjq-cai`. Anyone can run these
commands and **reproduce the exact sha256 below from source** — the build is
deterministic given the same toolchain and the same git commit.

## What the proposal upgrades to

| Field | Value |
|---|---|
| Source repo | `https://github.com/wilaq/clown-token` |
| Branch | `migration-endpoints` |
| Commit | `f13afe8` (pin this in the proposal) |
| Toolchain | dfx 0.16.1 / moc 0.10 / base 0.9.8 |
| Persistence | classic (same as currently-deployed CLOWN; lowest-risk in-place upgrade) |
| **sha256 (.wasm, uncompressed)** | `df655d9cc1c267df6f5025d0414d10ca515544750de3304f7fe67ce47b825477` |
| **sha256 (.wasm.gz, gzip ‑9)** | `c31e5cfa85fde4d8ac541c3972380a06edd9ed89eab6bd3d4ecf14466431b945` |

Either the raw `.wasm` or the gzipped `.wasm.gz` can be installed by
`install_code`; the IC management canister auto-detects gzip. Use whichever
form your SNS tooling expects, and publish the matching sha256.

## What changes between the deployed code and this build

Three files differ from joeyboeyy's `main`:

```
src/ICRC1/Canisters/Token.mo     — new migration endpoints, hardcoded pause-auth set
src/ICRC1/Types.mo               — adds `migration_controller : ?Principal` to InitArgs,
                                   adds the `ListBalancesPage` shape
src/ICRC1/lib.mo                 — list_balances + count_balances + MAX_PAGE_ROWS = 5_000
```

The exact diff against `main` (which is byte-identical to the deployed wasm
`0xadf0f33d…2322f`) is:

```sh
git diff origin/main..origin/migration-endpoints -- src/ICRC1/
```

### New endpoints added

| Endpoint | Visibility | Notes |
|---|---|---|
| `set_readonly(bool) -> Result` | restricted — see `is_pause_authorized` | Flips a stable `_migration_readonly` flag; while true, `icrc1_transfer` and `burn` reject with `TemporarilyUnavailable`. (Mint was already hardcoded `Unauthorized`.) |
| `is_readonly() -> bool query` | public | True iff transfers are paused. |
| `list_balances(start, limit) -> ListBalancesPage query` | **public** | Paginated dump of (Account, Balance). Server clamps `limit` to `MAX_PAGE_ROWS = 5_000`. Zero-balance accounts filtered. |
| `count_balances() -> nat query` | **public** | Count of non-zero accounts. |
| `get_migration_controller() -> opt principal query` | public | Returns the upgrade-arg-supplied delegated pauser (the orchestrator in proposal #1). |
| `get_pause_authorized() -> record query` | public | Returns the hardcoded pause-authorized set + the current `migration_controller`, on-chain. |

### Who can call `set_readonly`

Voters: search for `is_pause_authorized` in `src/ICRC1/Canisters/Token.mo`. The
auth check is:

```motoko
private func is_pause_authorized(caller : Principal) : Bool {
    Principal.equal(caller, LAUNCH_PRINCIPAL)             // odoge-…-sqe
    or Principal.equal(caller, EXTRA_PAUSE_PRINCIPAL)     // p2hgp-…-yqe
    or Principal.isController(caller)                     // current IC controllers (SNS)
    or is_migration_controller(caller);                   // upgrade-arg-supplied (orchestrator)
};
```

Specifically:

- `LAUNCH_PRINCIPAL` = `odoge-dr36c-i3lls-orjen-eapnp-now2f-dj63m-3bdcd-nztox-5gvzy-sqe`
- `EXTRA_PAUSE_PRINCIPAL` = `p2hgp-sncny-sb7r3-tczaj-aawx7-6ry3s-gzgtm-c5zqd-tb2ie-qnznp-yqe`
- Any **current IC controller** (`Principal.isController(caller)`): the SNS
  root + SNS governance today; tracks dynamically if the SNS rotates them.
- `_migration_controller`: the upgrade-arg-supplied principal (proposal #1
  upgrade args set this to the migration orchestrator's canister id, so the
  orchestrator can pause without a separate proposal).

That's it. **No other principal can pause.** Anyone can verify the live
hardcoded set with one query:

```sh
dfx canister --network ic --identity <any-secure-identity> call iwv6l-6iaaa-aaaal-ajjjq-cai get_pause_authorized
```

### What this upgrade does NOT change

- Total supply (preserved across `--mode upgrade`).
- Every holder's balance (preserved).
- Logo, name, symbol, fee, decimals, min_burn_amount, minting_account, archive,
  tx history (all preserved).
- `mint` is still hardcoded `Unauthorized: Minting is not allowed.` — no
  principal can mint, including the controllers.

## Reproducing the build (`df655d9c…` / `c31e5cfa…`)

You need:

1. `dfx 0.16.1` — install via `dfxvm` (or download from
   `https://github.com/dfinity/sdk/releases/tag/0.16.1`).
2. `mops` — the Motoko package manager.
3. `git` and a working internet connection for `mops install`.
4. Linux/macOS — bytes are deterministic across these on the same toolchain.

```sh
# 1) clone at the exact commit
git clone https://github.com/wilaq/clown-token.git clown-verify
cd clown-verify
git fetch origin migration-endpoints
git checkout f13afe8

# 2) make sure dfx 0.16.1 is what's invoked
dfx --version    # should print "dfx 0.16.1"

# 3) install Motoko deps (pinned in mops.toml — base 0.9.8 etc.)
mops install

# 4) start a clean replica + build (dfx needs a live replica to register
#    a canister id for the build; the resulting wasm bytes are independent
#    of the canister id, since the source has no `canister:` aliases).
dfx start --background --clean
dfx canister create icrc1 --no-wallet
dfx build icrc1

# 5) the wasm + sha
sha256sum .dfx/local/canisters/icrc1/icrc1.wasm
# Expected:
# df655d9cc1c267df6f5025d0414d10ca515544750de3304f7fe67ce47b825477  .dfx/local/canisters/icrc1/icrc1.wasm

# 6) optional: also produce + verify the .wasm.gz
gzip -kf9 .dfx/local/canisters/icrc1/icrc1.wasm
sha256sum .dfx/local/canisters/icrc1/icrc1.wasm.gz
# Expected:
# c31e5cfa85fde4d8ac541c3972380a06edd9ed89eab6bd3d4ecf14466431b945  .dfx/local/canisters/icrc1/icrc1.wasm.gz

dfx stop
```

If your local sha256 matches the table at the top of this doc, you have built
byte-for-byte the same wasm the SNS proposal references — independent of
anything published by the proposer. **That's the verification.**

## Cross-check the candid surface (sanity)

```sh
ic-wasm .dfx/local/canisters/icrc1/icrc1.wasm metadata candid:service \
  | grep -E 'set_readonly|is_readonly|list_balances|count_balances|get_migration_controller|get_pause_authorized|migration_exporters'
```

You should see the first six methods present, and `migration_exporters` should
**not** appear anywhere — confirming exports are public and there's no exporter
allow-list.

## Reproducibility note

The deployed mainnet wasm (`0xadf0f33d…2322f`) was independently confirmed
byte-identical to a `main`-branch build with this same toolchain earlier this
project, so this build path is known to be reproducible. If your local sha256
differs, the most likely cause is a dfx / mops version mismatch — double-check
with `dfx --version` and `cat mops.toml`.
