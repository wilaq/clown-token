# CLOWN — SNS proposal #1 upgrade kit

This is the artifact set for the SNS upgrade proposal of `iwv6l-6iaaa-aaaal-ajjjq-cai`.
The upgrade adds **migration endpoints** (`set_readonly` / `list_balances` /
`count_balances` / `get_migration_controller` / `get_pause_authorized`) to the
existing motoko CLOWN ledger so the migration to a modern rust ICRC-3 ledger
can be driven on-chain in subsequent proposals. **It does not move balances,
change the logo, change the fee, or do anything user-visible at this stage.**

| | |
|---|---|
| Target canister | `iwv6l-6iaaa-aaaal-ajjjq-cai` |
| Mode | `upgrade` (in-place; balances + supply + logo preserved) |
| Branch | `migration-endpoints` |
| Commit | `f13afe8` |
| Toolchain | dfx 0.16.1 / moc 0.10 / base 0.9.8 (classic persistence; same as deployed) |
| Wasm | `clown-migration-endpoints.wasm` (676 759 B) — sha256 `df655d9cc1c267df6f5025d0414d10ca515544750de3304f7fe67ce47b825477` |
| Wasm.gz | `clown-migration-endpoints.wasm.gz` (214 439 B) — sha256 `c31e5cfa85fde4d8ac541c3972380a06edd9ed89eab6bd3d4ecf14466431b945` |
| Upgrade args (binary) | `upgrade_args.bin` (204 B) — sha256 `bb477c031b283a0b2d366bda9a75e82d377b99a3bfd5d433965ca96d34b1f285` |
| Upgrade args (hex)    | `upgrade_args.hex` (408 chars) |

## Auth model after the upgrade

`set_readonly` (the only mutator) is restricted to:

- `odoge-dr36c-i3lls-orjen-eapnp-now2f-dj63m-3bdcd-nztox-5gvzy-sqe` — **launch principal** (hardcoded)
- `p2hgp-sncny-sb7r3-tczaj-aawx7-6ry3s-gzgtm-c5zqd-tb2ie-qnznp-yqe` — extra pause principal (hardcoded)
- Any current IC controller — checked at call time via `Principal.isController` (the SNS today; if the SNS rotates controllers, the check tracks automatically)
- `_migration_controller` — set by these upgrade args to the **launch principal**

`list_balances` and `count_balances` are **PUBLIC** — anyone can call.

`mint` remains hardcoded `Unauthorized: Minting is not allowed.` (unchanged
from the deployed code).

See `VERIFY_WASM.md` in this directory for the full verifier guide
(reproducible source-to-bytes build).

## Submit the proposal (with the launch identity)

Pick whichever SNS tool your governance setup uses. Two common ones:

### `quill sns`

```sh
quill sns make-upgrade-canister-proposal \
  --target-canister-id  iwv6l-6iaaa-aaaal-ajjjq-cai \
  --wasm-path           clown-migration-endpoints.wasm.gz \
  --canister-upgrade-arg-path upgrade_args.bin \
  --mode upgrade \
  --proposal-title      "Add migration endpoints (set_readonly + public list_balances)" \
  --proposal-summary-path UPGRADE.md \
  --pem-file            ~/.config/dfx/identity/launch/identity.pem \
  > proposal.json
quill send proposal.json
```

### `sns-cli`

```sh
sns propose \
  --network ic \
  upgrade-sns-controlled-canister \
  --target-canister-id  iwv6l-6iaaa-aaaal-ajjjq-cai \
  --wasm                clown-migration-endpoints.wasm.gz \
  --upgrade-arg         upgrade_args.bin \
  --mode                Upgrade \
  --title               "Add migration endpoints (set_readonly + public list_balances)" \
  --summary-file        UPGRADE.md
```

The proposal will list the wasm's sha256 as the module hash; voters compare
to the value in this file (and reproduce it from source per `VERIFY_WASM.md`).

## Post-upgrade smoke (any wallet can run)

```sh
# Auth surface — voters can verify on-chain after the upgrade lands
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai get_pause_authorized
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai get_migration_controller

# Public reads — anyone, no identity needed
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai count_balances
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai 'list_balances' '(0, 10)'

# Pause check — these should NOT change after the upgrade
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai icrc1_total_supply
dfx canister --network ic call iwv6l-6iaaa-aaaal-ajjjq-cai icrc1_metadata | grep icrc1:logo
```
