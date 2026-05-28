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
`migration_controller = <orchestrator canister id>`.

This adds three endpoints and a read-only gate, **preserving all balances and
the logo** (it's an in-place `--mode upgrade`, not a reinstall):
- `set_readonly(bool)` — controller-only; freezes `icrc1_transfer` / `burn`.
- `is_readonly()` / `get_migration_controller()` — public views.
- `list_balances(start, limit)` — controller-only paginated balance dump,
  zero-balance entries filtered.

Nothing user-visible changes; CLOWN is still a normal ICRC-1 ledger.

> The read-only flag and controller live as **top-level stable vars**, not
> inside the token record, so this upgrade is stable-signature-safe. The
> rehearsal's step C gates exactly this upgrade.

### 2. SNS proposal #2 — add the orchestrator as a controller of the ledger
So the orchestrator can call `install_code` on the CLOWN canister in step 4.

### 3. Independent pre-snapshot (verification setup)
One or more independent parties pull their own balance snapshot (via the new
`list_balances`, or by walking history) and keep it for step 5.

### 4. Run the orchestrator (`execute_all`, callable by the DAO)
The orchestrator walks a state machine, observable any time via `get_status()`:

1. **SettingReadonly** — `set_readonly(true)` on the source. Transfers/burns now
   reject with `TemporarilyUnavailable`. icpswap and other pools can no longer
   move balances, so the snapshot is **atomic**.
2. **Snapshotting** — paginate `list_balances` (bounded per call, resumable).
   Hard stop: the summed balances must equal the source's live
   `icrc1_total_supply`; a mismatch means the export missed holders or the
   ledger wasn't frozen — migration aborts. An optional operator checkpoint
   (the supply value the DAO inspected) is a second hard stop.
3. **Installing** — `install_code(mode = reinstall)` on the **same canister id**
   with the dfinity rust `ic-icrc1-ledger` wasm and an init that carries: the
   snapshot as `initial_balances`, the captured `token_name`/`symbol`/`decimals`/
   `transfer_fee`, the **logo** (`icrc1:logo` metadata), ICRC-2/3 feature flags,
   and a **blackhole `minting_account`** (mint neutralized — see below). A size
   guard refuses to proceed if wasm + balances would exceed the message ceiling.
4. **Verifying** — total supply matches the snapshot; ICRC-3 surface present; a
   sample of holder balances round-trips.
5. **Done**.

### 5. Verification window
Independent parties compare the migrated ledger's balances to the snapshot they
pulled in step 3. The rehearsal does the exhaustive version of this
(`11_verify_post_migration.mjs`, every holder).

### 6. SNS proposal #3 — return control
Remove the orchestrator from the ledger's controllers; control is fully back
with Sneed DAO. Same canister id, every balance intact, logo intact, now
ICRC-1/2/3 compliant.

If anything in steps 1–4 misbehaved, the step-0 snapshot is the rollback path.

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
| A2 | `08_build_original.sh` `BUILD_BRANCH=migration-endpoints` | builds the classic endpoints wasm (moc 0.10) — the proposal-#1 wasm |
| B | `09_seed_original.sh` + `09b_distribute.mjs` | deploys the original, loads txs via plain transfers (no mint) |
| C | `10_upgrade_in_place.sh` (→ `10d` `install_code`) + `10b_verify_upgrade.mjs` | **classic→classic in-place upgrade preserves every balance + supply + logo; new endpoints live** (HARD GATE) |
| D | `02b` + `07` + `11_verify_post_migration.mjs` | orchestrated reinstall to rust; every holder balance + supply + logo + ICRC-3 surface verified |

If the step-C upgrade gate fails, the rehearsal stops there (by design) — see
`out/upgrade_report.json`.

### Last rehearsal result — ✅ PASS

A full clean `make migration-rehearse` (profile: 60 holders seeded from genesis,
120 transfers) passed every gate on a local dfx 0.30 replica:

- **Step B** — original `main` wasm installed; 60/60 holders funded, transfers
  applied; 61 non-zero holders; supply `999_999_999_994_050_000` (down from
  `1e18` by burned fees); logo present.
- **Step C (HARD GATE)** — classic→classic `install_code` upgrade to the
  `migration-endpoints` build. `out/upgrade_report.json`:
  `state_preserved: true` — supply, all 61 balances, and the logo preserved;
  `is_readonly == false`; `get_migration_controller == <orchestrator>`;
  `list_balances` live. Zero mismatches.
- **Step D** — orchestrated reinstall to the rust ICRC-3 ledger.
  `[orchestrator] PASS holders=61 snapshot_supply == new_supply`.
  `out/post_migration_report.json`: `pass: true` — per-holder balances match,
  supply matches, `icrc1:logo` present, ICRC-3 surface present, symbol correct.

The two independent supply stop-gates (snapshot `summed == live supply` before
install, new-ledger `supply == snapshot` after) both held. Re-run any time with
`make migration-clean && make migration-rehearse`.
