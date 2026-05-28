//! CLOWN migration orchestrator.
//!
//! Drives the migration of the existing motoko CLOWN ledger onto the dfinity
//! rust icrc-ledger via balance-snapshot reinstall. Designed so an SNS / DAO
//! can pass control of the source ledger to this canister via proposal, let
//! it execute the migration, and reclaim control afterward.
//!
//! State machine (single-threaded; reentrancy guarded by `BUSY`):
//!   Idle → SettingReadonly → Snapshotting → Installing → Verifying → Done
//!   any → Failed { stage, error }
//!
//! See `migration_orchestrator.did` for the candid interface.

use candid::{CandidType, Nat, Principal};
use ic_cdk::api::management_canister::main::{
    CanisterInstallMode, InstallCodeArgument,
};
use ic_cdk_macros::{init, post_upgrade, pre_upgrade, query, update};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;

// ===========================================================================
// Types shared with the source motoko ledger and the target rust ledger.
// ===========================================================================

#[derive(CandidType, Deserialize, Serialize, Clone, Debug, PartialEq, Eq, Hash)]
pub struct Account {
    pub owner: Principal,
    pub subaccount: Option<serde_bytes::ByteBuf>,
}

/// Motoko's `Result.Result<T, E>` uses the lowercase tags `#ok` / `#err`, which
/// don't match rust's `Result<T, E>` (Candid renders as `Ok` / `Err`). Use this
/// shim type for calls into the patched motoko ledger.
#[derive(CandidType, Deserialize, Debug)]
enum MotokoResult {
    #[serde(rename = "ok")]
    Ok,
    #[serde(rename = "err")]
    Err(String),
}

/// shim type for calls into the patched rust ledger (clown_custom_queries.patch).
/// The rust ledger returns std `Result<(), String>` which candid encodes as
/// `variant { Ok; Err : text }` (uppercase) — same shape, different tag case
/// than the motoko one, so a distinct serde-rename is needed.
#[derive(CandidType, Deserialize, Debug)]
enum RustResult {
    Ok,
    Err(String),
}

/// Mirror of the migration-endpoints motoko ledger's `ListBalancesPage`. The
/// motoko side server-clamps the page (MAX_PAGE_ROWS = 5000) and returns
/// `next_offset = None` once exhausted, so the orchestrator drives pagination
/// off the explicit signal instead of inferring "more?" from `entries.len()`.
#[derive(CandidType, Deserialize, Debug)]
struct ListBalancesPage {
    entries: Vec<(Account, Nat)>,
    total: Nat,
    next_offset: Option<Nat>,
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct InitArgs {
    /// The motoko CLOWN ledger we're migrating from.
    pub source_canister_id: Principal,
    /// The gzipped wasm of the dfinity rust icrc-ledger. Embedded directly in
    /// the orchestrator's init args so the SNS proposal can audit exactly
    /// which wasm bytes will be installed.
    pub target_wasm_module: serde_bytes::ByteBuf,
    /// The Init record for the target ledger, with `initial_balances = vec {}`.
    /// At Install time we splice the snapshot in. NOTE: `minting_account` here
    /// is the FINAL minting account of the new ledger — default to a blackhole
    /// principal to keep mint neutralized (the rust ledger lets `minting_account`
    /// mint, unlike the motoko ledger which hard-disables it). It is NOT
    /// changeable after install (rust UpgradeArgs has no minting_account field),
    /// so it must be correct at install time.
    pub target_init_template: TargetInitTemplate,
    /// OPTIONAL operator checkpoint. If `Some`, the orchestrator hard-fails
    /// unless the snapshot sum equals this exact value — catches "supply changed
    /// since the human inspected it". Capture it right before execution, never
    /// stale. If `None`, the checkpoint is skipped (the summed-vs-live-supply
    /// invariant below is always enforced regardless).
    pub expected_total_supply: Option<Nat>,
    /// OPTIONAL extra authorized principal (e.g. the SNS governance canister id)
    /// accepted in addition to the canister's own controllers. Lets auth work
    /// even where self `canister_status` is restricted.
    pub expected_controller: Option<Principal>,
    /// Number of (account, balance) rows per `list_balances` call.
    /// Default 5000 if you pass None.
    pub page_size: Option<u32>,
    /// Safety ceiling on the assembled single-shot install arg (bytes). If the
    /// encoded init (wasm + balances) would exceed this, Installing hard-fails
    /// with guidance rather than silently over-stuffing the message. Default
    /// 1_800_000 (just under the ~2 MiB inter-canister message limit).
    pub max_install_arg_bytes: Option<u64>,
}

/// Mirror of the rust icrc-ledger's `Init` record, minus `initial_balances`
/// (which the orchestrator splices in from the snapshot).
#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct TargetInitTemplate {
    pub minting_account: Account,
    pub fee_collector_account: Option<Account>,
    pub transfer_fee: Nat,
    pub decimals: Option<u8>,
    pub max_memo_length: Option<u16>,
    pub token_symbol: String,
    pub token_name: String,
    pub metadata: Vec<(String, MetadataValue)>,
    pub feature_flags: Option<FeatureFlags>,
    pub archive_options: ArchiveOptions,
    pub index_principal: Option<Principal>,
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub enum MetadataValue {
    Nat(Nat),
    Int(candid::Int),
    Text(String),
    Blob(serde_bytes::ByteBuf),
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct FeatureFlags {
    pub icrc2: bool,
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct ArchiveOptions {
    pub num_blocks_to_archive: u64,
    pub max_transactions_per_response: Option<u64>,
    pub trigger_threshold: u64,
    pub max_message_size_bytes: Option<u64>,
    pub cycles_for_archive_creation: Option<u64>,
    pub node_max_memory_size_bytes: Option<u64>,
    pub controller_id: Principal,
    pub more_controller_ids: Option<Vec<Principal>>,
}

/// The full Init record passed to the rust icrc-ledger. For the migration
/// path, `initial_balances` is always `vec![]` (balances flow through
/// `import_balances` instead), and the three migration fields are set:
/// `paused: Some(true)`, `migration_loader: Some(self_id)`,
/// `expected_total_supply: Some(snapshot_sum)`. See install_phase.
#[derive(CandidType, Serialize, Clone, Debug)]
struct TargetInitArgs {
    minting_account: Account,
    fee_collector_account: Option<Account>,
    transfer_fee: Nat,
    decimals: Option<u8>,
    max_memo_length: Option<u16>,
    token_symbol: String,
    token_name: String,
    metadata: Vec<(String, MetadataValue)>,
    initial_balances: Vec<(Account, Nat)>,
    feature_flags: Option<FeatureFlags>,
    archive_options: ArchiveOptions,
    index_principal: Option<Principal>,
    paused: Option<bool>,
    migration_loader: Option<Principal>,
    expected_total_supply: Option<Nat>,
}

#[derive(CandidType, Serialize, Clone, Debug)]
enum TargetLedgerArg {
    Init(TargetInitArgs),
    Upgrade(Option<()>),
}

// ===========================================================================
// State machine
// ===========================================================================

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub enum Phase {
    Idle,
    SettingReadonly,
    Snapshotting {
        offset: u64,
        rows_so_far: u64,
    },
    Installing,
    /// Chunked balance load: orchestrator pages the snapshot to the (now-
    /// installed, paused, empty) rust ledger's `import_balances`. Resumable
    /// — re-entered repeatedly by `execute_all`'s polling loop with the
    /// persisted `batch_offset` until exhausted, then transitions to
    /// Finalizing.
    Importing {
        batch_offset: u64,
        imported_so_far: Nat,
    },
    /// Single call to the new ledger's `finalize_migration` to lock the
    /// import phase (one-way Loading → Locked). Transitions to Verifying.
    Finalizing,
    Verifying {
        sampled: u64,
        mismatches: u64,
    },
    Done {
        snapshot_supply: Nat,
        new_supply: Nat,
        holders: u64,
    },
    Failed {
        stage: String,
        error: String,
    },
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct Status {
    pub phase: Phase,
    pub source_canister_id: Principal,
    pub holders_snapshotted: u64,
    pub last_log: String,
}

/// In-memory state (re-derived from persisted state on upgrade).
struct State {
    init: InitArgs,
    phase: Phase,
    snapshot: Vec<(Account, Nat)>,
    last_log: String,
}

impl State {
    fn new(init: InitArgs) -> Self {
        let source = init.source_canister_id;
        Self {
            init,
            phase: Phase::Idle,
            snapshot: Vec::new(),
            last_log: format!("initialized; source={}", source),
        }
    }

    fn status(&self) -> Status {
        Status {
            phase: self.phase.clone(),
            source_canister_id: self.init.source_canister_id,
            holders_snapshotted: self.snapshot.len() as u64,
            last_log: self.last_log.clone(),
        }
    }
}

thread_local! {
    static STATE: RefCell<Option<State>> = const { RefCell::new(None) };
    static BUSY: RefCell<bool> = const { RefCell::new(false) };
}

fn with_state<R>(f: impl FnOnce(&State) -> R) -> R {
    STATE.with(|s| {
        let borrow = s.borrow();
        let state = borrow.as_ref().expect("state not initialized");
        f(state)
    })
}

fn with_state_mut<R>(f: impl FnOnce(&mut State) -> R) -> R {
    STATE.with(|s| {
        let mut borrow = s.borrow_mut();
        let state = borrow.as_mut().expect("state not initialized");
        f(state)
    })
}

// ===========================================================================
// Authorization
// ===========================================================================

/// Caller must be a controller of this canister (i.e. Sneed DAO on mainnet,
/// the dfx identity locally). Anyone outside is rejected.
async fn assert_caller_is_controller() -> Result<(), String> {
    let caller = ic_cdk::api::caller();
    if caller == Principal::anonymous() {
        return Err("Anonymous caller is not authorized".into());
    }
    let self_id = ic_cdk::api::id();
    let (canister_status,) = ic_cdk::api::management_canister::main::canister_status(
        ic_cdk::api::management_canister::main::CanisterIdRecord {
            canister_id: self_id,
        },
    )
    .await
    .map_err(|(code, msg)| format!("canister_status failed: {code:?} {msg}"))?;
    let expected_controller = with_state(|s| s.init.expected_controller);
    let allowed = canister_status.settings.controllers.iter().any(|p| *p == caller)
        || expected_controller == Some(caller);
    if allowed {
        Ok(())
    } else {
        Err(format!(
            "Caller {} is not in controllers list ({}) nor the expected_controller",
            caller,
            canister_status
                .settings
                .controllers
                .iter()
                .map(|p| p.to_text())
                .collect::<Vec<_>>()
                .join(",")
        ))
    }
}

fn busy_lock() -> Result<BusyGuard, String> {
    BUSY.with(|b| {
        let mut borrow = b.borrow_mut();
        if *borrow {
            return Err("Another orchestrator method is already in flight".into());
        }
        *borrow = true;
        Ok(BusyGuard)
    })
}

struct BusyGuard;
impl Drop for BusyGuard {
    fn drop(&mut self) {
        BUSY.with(|b| *b.borrow_mut() = false);
    }
}

fn log(msg: impl Into<String>) {
    let m = msg.into();
    ic_cdk::println!("[orchestrator] {}", m);
    with_state_mut(|s| s.last_log = m);
}

// ===========================================================================
// init / upgrade hooks
// ===========================================================================

#[init]
fn init(args: InitArgs) {
    STATE.with(|s| *s.borrow_mut() = Some(State::new(args)));
}

#[pre_upgrade]
fn pre_upgrade() {
    let snapshot = STATE.with(|s| {
        let borrow = s.borrow();
        let state = borrow.as_ref().expect("state not initialized");
        (
            state.init.clone(),
            state.phase.clone(),
            state.snapshot.clone(),
            state.last_log.clone(),
        )
    });
    ic_cdk::storage::stable_save((snapshot,)).expect("stable_save failed");
}

#[post_upgrade]
fn post_upgrade() {
    let ((init, phase, snapshot, last_log),): ((InitArgs, Phase, Vec<(Account, Nat)>, String),) =
        ic_cdk::storage::stable_restore().expect("stable_restore failed");
    STATE.with(|s| {
        *s.borrow_mut() = Some(State {
            init,
            phase,
            snapshot,
            last_log,
        });
    });
}

// ===========================================================================
// Public queries
// ===========================================================================

#[query]
fn get_status() -> Status {
    with_state(|s| s.status())
}

/// Returns the current snapshot in pages. Useful for off-canister inspection
/// after Snapshotting completes and before Installing — operator can spot-check
/// the snapshot before authorising the destructive reinstall.
#[query]
fn get_snapshot_page(start: u64, limit: u64) -> Vec<(Account, Nat)> {
    let cap = std::cmp::min(limit, 5000) as usize;
    with_state(|s| {
        let start = start as usize;
        if start >= s.snapshot.len() {
            return Vec::new();
        }
        let end = std::cmp::min(start + cap, s.snapshot.len());
        s.snapshot[start..end].to_vec()
    })
}

// ===========================================================================
// Phase driver — public update
// ===========================================================================

/// Advance the state machine by exactly one step, dispatching on the CURRENT
/// phase. Each phase is a no-op / pass-through once already past it, so this is
/// safe to call repeatedly and resumes from wherever the persisted phase left
/// off (E2). Snapshotting advances a bounded number of pages per call and stays
/// in Snapshotting until the export is complete.
async fn advance_one() -> Result<Phase, String> {
    let current = with_state(|s| s.phase.clone());
    match current {
        Phase::Idle => set_readonly_phase().await,
        Phase::SettingReadonly => set_readonly_phase().await,
        Phase::Snapshotting { .. } => snapshot_phase().await,
        Phase::Installing => install_phase().await,
        Phase::Importing { .. } => import_phase().await,
        Phase::Finalizing => finalize_phase().await,
        Phase::Verifying { .. } => verify_phase().await,
        Phase::Done { .. } => Ok(current),
        Phase::Failed { stage, error } => Err(format!("in Failed({stage}): {error}")),
    }
}

/// Idempotent per-phase advance — one step per call. Useful for human-paced
/// migrations where each phase wants explicit operator confirmation, and for
/// driving the bounded snapshot from off-chain.
#[update]
async fn execute_phase() -> Result<Phase, String> {
    assert_caller_is_controller().await?;
    let _guard = busy_lock()?;
    advance_one().await
}

/// Drive the state machine to a terminal phase. Dispatches by current phase
/// each iteration (so it resumes correctly after a partial run and loops the
/// bounded snapshot until the export completes). Halts on Done or Failed.
#[update]
async fn execute_all() -> Result<Status, String> {
    assert_caller_is_controller().await?;
    let _guard = busy_lock()?;

    loop {
        let phase = with_state(|s| s.phase.clone());
        match phase {
            Phase::Done { .. } => break,
            Phase::Failed { stage, error } => return Err(format!("{stage}: {error}")),
            _ => {
                advance_one().await?;
            }
        }
    }
    Ok(with_state(|s| s.status()))
}

/// Emergency: re-enable writes on the source ledger. Only callable before
/// Installing (after install_code, the old wasm is gone and "abort" is moot).
#[update]
async fn abort_and_restore_source() -> Result<(), String> {
    assert_caller_is_controller().await?;
    let _guard = busy_lock()?;

    let phase = with_state(|s| s.phase.clone());
    if matches!(
        phase,
        Phase::Installing
            | Phase::Importing { .. }
            | Phase::Finalizing
            | Phase::Verifying { .. }
            | Phase::Done { .. }
    ) {
        return Err(format!("Cannot abort from phase {phase:?}"));
    }
    let source = with_state(|s| s.init.source_canister_id);
    let res: Result<(MotokoResult,), _> =
        ic_cdk::call(source, "set_readonly", (false,)).await;
    match res {
        Ok((MotokoResult::Ok,)) => {
            log("aborted: set_readonly(false) on source");
            with_state_mut(|s| {
                s.phase = Phase::Idle;
                s.snapshot.clear();
            });
            Ok(())
        }
        Ok((MotokoResult::Err(e),)) => Err(format!("source rejected set_readonly: {e}")),
        Err((code, msg)) => Err(format!("call failed: {code:?} {msg}")),
    }
}

// ===========================================================================
// Phase implementations
// ===========================================================================

async fn set_readonly_phase() -> Result<Phase, String> {
    with_state_mut(|s| s.phase = Phase::SettingReadonly);
    log("set_readonly_phase: calling source.set_readonly(true)");

    let source = with_state(|s| s.init.source_canister_id);
    let res: Result<(MotokoResult,), _> =
        ic_cdk::call(source, "set_readonly", (true,)).await;
    match res {
        Ok((MotokoResult::Ok,)) => {}
        Ok((MotokoResult::Err(e),)) => return fail("SettingReadonly", e),
        Err((code, msg)) => {
            return fail("SettingReadonly", format!("call failed: {code:?} {msg}"));
        }
    }

    // Confirm via the query.
    let (is_readonly,): (bool,) = ic_cdk::call(source, "is_readonly", ())
        .await
        .map_err(|(c, m)| format!("is_readonly call failed: {c:?} {m}"))?;
    if !is_readonly {
        return fail(
            "SettingReadonly",
            "source.is_readonly() returned false after set_readonly(true)".into(),
        );
    }

    with_state_mut(|s| {
        s.phase = Phase::Snapshotting {
            offset: 0,
            rows_so_far: 0,
        };
        s.snapshot.clear();
    });
    log("set_readonly_phase: done; source is readonly");
    Ok(with_state(|s| s.phase.clone()))
}

/// Max `list_balances` pages to pull per `snapshot_phase` invocation. Bounds
/// the per-message instruction cost so a large holder set can't trap a single
/// call (B2). The off-chain driver calls execute_phase/execute_all repeatedly;
/// each call is a fresh message with a full instruction budget, resuming from
/// the persisted offset.
const PAGES_PER_CALL: u64 = 20;

async fn snapshot_phase() -> Result<Phase, String> {
    let (source, page_size) = with_state(|s| {
        (
            s.init.source_canister_id,
            s.init.page_size.unwrap_or(5000) as u64,
        )
    });

    // B3: re-assert the source is frozen before reading a page-batch, so a
    // mis-sequenced run can never snapshot a live (mutating) ledger.
    let (is_readonly,): (bool,) = ic_cdk::call(source, "is_readonly", ())
        .await
        .map_err(|(c, m)| format!("is_readonly check failed: {c:?} {m}"))?;
    if !is_readonly {
        return fail("Snapshotting", "source is not read-only mid-snapshot".into());
    }

    let mut offset = match with_state(|s| s.phase.clone()) {
        Phase::Snapshotting { offset, .. } => offset,
        _ => 0,
    };

    // Pull at most PAGES_PER_CALL pages this invocation.
    let mut pages = 0u64;
    let mut complete = false;
    loop {
        if pages >= PAGES_PER_CALL {
            break; // bounded; stay in Snapshotting, resume next call
        }
        let (page,): (ListBalancesPage,) =
            ic_cdk::call(source, "list_balances", (Nat::from(offset), Nat::from(page_size)))
                .await
                .map_err(|(c, m)| format!("list_balances call failed: {c:?} {m}"))?;
        let received = page.entries.len() as u64;
        let exhausted = page.next_offset.is_none();
        with_state_mut(|s| {
            s.snapshot.extend(page.entries);
            s.phase = Phase::Snapshotting {
                offset: offset + received,
                rows_so_far: s.snapshot.len() as u64,
            };
        });
        offset += received;
        pages += 1;
        if exhausted {
            complete = true;
            break;
        }
    }
    log(format!(
        "snapshot_phase: offset={} cumulative={} complete={}",
        offset,
        with_state(|s| s.snapshot.len()),
        complete,
    ));
    if !complete {
        // More pages remain; caller loops back into snapshot_phase.
        return Ok(with_state(|s| s.phase.clone()));
    }

    // ---- export complete: integrity gates (A1) ----
    let (supply,): (Nat,) = ic_cdk::call(source, "icrc1_total_supply", ())
        .await
        .map_err(|(c, m)| format!("icrc1_total_supply call failed: {c:?} {m}"))?;
    let summed: Nat = with_state(|s| {
        s.snapshot
            .iter()
            .fold(Nat::from(0u32), |acc, (_, b)| acc + b.clone())
    });
    // HARD STOP: the snapshot must account for every token. summed == live
    // total_supply by construction; a mismatch means the export missed holders
    // or the ledger wasn't truly frozen. Do not migrate.
    if summed != supply {
        return fail(
            "Snapshotting",
            format!("integrity stop: summed balances {summed} != live total_supply {supply}"),
        );
    }
    // OPTIONAL operator checkpoint: only enforced if armed.
    if let Some(expected) = with_state(|s| s.init.expected_total_supply.clone()) {
        if summed != expected {
            return fail(
                "Snapshotting",
                format!("operator checkpoint stop: summed {summed} != expected {expected}"),
            );
        }
    }

    with_state_mut(|s| s.phase = Phase::Installing);
    log(format!("snapshot_phase: complete, {summed} across {} holders", with_state(|s| s.snapshot.len())));
    Ok(with_state(|s| s.phase.clone()))
}

async fn install_phase() -> Result<Phase, String> {
    with_state_mut(|s| s.phase = Phase::Installing);
    log("install_phase: assembling init args + calling install_code");

    let (source, wasm, template, snapshot) = with_state(|s| {
        (
            s.init.source_canister_id,
            s.init.target_wasm_module.clone(),
            s.init.target_init_template.clone(),
            s.snapshot.clone(),
        )
    });

    let holders = snapshot.len() as u64;
    // Compute the declared snapshot supply — the rust ledger's
    // finalize_migration hard-fails if imported_so_far != expected. This is
    // the orchestrator's pre-commit + the ledger's post-commit check forming
    // a sandwich around the chunked import (the two independent supply gates).
    let expected_supply: Nat = snapshot
        .iter()
        .map(|(_, amount)| amount.clone())
        .fold(Nat::from(0u64), |acc, n| acc + n);

    // Migration target: install EMPTY + PAUSED + loader = self, expected = sum.
    // Balances flow exclusively through `import_balances` afterwards. This
    // sidesteps the single-shot ~2 MB ceiling we used to hit at high holder
    // counts (the old hard-stop guidance is now historical).
    let init_args = TargetInitArgs {
        minting_account: template.minting_account,
        fee_collector_account: template.fee_collector_account,
        transfer_fee: template.transfer_fee,
        decimals: template.decimals,
        max_memo_length: template.max_memo_length,
        token_symbol: template.token_symbol,
        token_name: template.token_name,
        metadata: template.metadata,
        initial_balances: vec![],
        feature_flags: template.feature_flags,
        archive_options: template.archive_options,
        index_principal: template.index_principal,
        paused: Some(true),
        migration_loader: Some(ic_cdk::id()),
        expected_total_supply: Some(expected_supply.clone()),
    };
    let ledger_arg = TargetLedgerArg::Init(init_args);
    let encoded = candid::encode_one(&ledger_arg)
        .map_err(|e| format!("candid encode failed: {e}"))?;

    // Defence-in-depth size guard (now only wasm + ~1 KB of config; should
    // always fit, but keep the check so a misconfigured ceiling fails loud).
    let ceiling = with_state(|s| s.init.max_install_arg_bytes.unwrap_or(1_800_000));
    let total = wasm.len() as u64 + encoded.len() as u64;
    if total > ceiling {
        return fail(
            "Installing",
            format!(
                "install too large: wasm {} B + init {} B = {} B > ceiling {} B \
                 ({} holders to be imported via import_balances after install).",
                wasm.len(),
                encoded.len(),
                total,
                ceiling,
                holders,
            ),
        );
    }
    log(format!(
        "install_phase: empty + paused install ({} holders pending import, expected_supply {expected_supply}, wasm {} B + init {} B = {} B)",
        holders, wasm.len(), encoded.len(), total
    ));

    let install_args = InstallCodeArgument {
        mode: CanisterInstallMode::Reinstall,
        canister_id: source,
        wasm_module: wasm.into_vec(),
        arg: encoded,
    };

    match ic_cdk::api::management_canister::main::install_code(install_args).await {
        Ok(()) => {
            log("install_phase: install_code succeeded; transitioning to Importing");
            with_state_mut(|s| s.phase = Phase::Importing {
                batch_offset: 0,
                imported_so_far: Nat::from(0u64),
            });
            Ok(with_state(|s| s.phase.clone()))
        }
        Err((code, msg)) => fail("Installing", format!("install_code failed: {code:?} {msg}")),
    }
}

// ===========================================================================
// Chunked import + finalize (post-install; the new ledger is already running
// the rust wasm by the time we get here).
// ===========================================================================

/// How many balance entries per `import_balances` call. Stays well under
/// MAX_IMPORT_BATCH = 5_000 on the ledger side; ~4_500 × ~70 B candid ≈ 315 KB
/// per message, comfortably under the 2 MB reply ceiling.
const IMPORT_BATCH_SIZE: usize = 4_500;
/// How many batches per `execute_phase` round, mirroring snapshot_phase's
/// PAGES_PER_CALL pattern: the harness loops execute_phase, so each round is a
/// fresh message with a full instruction budget. 4 × 4_500 = 18_000 mints
/// per round — within the per-message instruction budget even at the rust
/// ledger's mint cost.
const IMPORT_BATCHES_PER_CALL: u64 = 4;

async fn import_phase() -> Result<Phase, String> {
    let (source, snapshot, mut batch_offset, mut imported_so_far) = with_state(|s| {
        let (off, imp) = match &s.phase {
            Phase::Importing {
                batch_offset,
                imported_so_far,
            } => (*batch_offset, imported_so_far.clone()),
            _ => (0, Nat::from(0u64)),
        };
        (
            s.init.source_canister_id,
            s.snapshot.clone(),
            off,
            imp,
        )
    });

    let total_rows = snapshot.len() as u64;
    if batch_offset >= total_rows {
        log("import_phase: all batches already imported; transitioning to Finalizing");
        with_state_mut(|s| s.phase = Phase::Finalizing);
        return Ok(with_state(|s| s.phase.clone()));
    }

    let mut batches_done_this_round: u64 = 0;
    while batches_done_this_round < IMPORT_BATCHES_PER_CALL && batch_offset < total_rows {
        let end = std::cmp::min(batch_offset as usize + IMPORT_BATCH_SIZE, snapshot.len());
        let batch: Vec<(Account, Nat)> = snapshot[batch_offset as usize..end].to_vec();
        let batch_sum: Nat = batch
            .iter()
            .map(|(_, n)| n.clone())
            .fold(Nat::from(0u64), |acc, n| acc + n);
        let batch_rows = batch.len() as u64;

        // Use the candid-result shape on the ledger side: Result<(), String>.
        let call_result: Result<(RustResult,), _> =
            ic_cdk::call(source, "import_balances", (batch,)).await;
        match call_result {
            Ok((RustResult::Ok,)) => {
                batch_offset += batch_rows;
                imported_so_far += batch_sum;
                batches_done_this_round += 1;
            }
            Ok((RustResult::Err(e),)) => {
                return fail(
                    "Importing",
                    format!("ledger.import_balances returned Err: {e}"),
                );
            }
            Err((code, msg)) => {
                return fail(
                    "Importing",
                    format!("import_balances call failed: {code:?} {msg}"),
                );
            }
        }
    }

    // Persist progress; the harness will loop us back here if more batches remain.
    let next_phase = if batch_offset >= total_rows {
        log(format!(
            "import_phase: all {} rows imported (sum {}); transitioning to Finalizing",
            total_rows, imported_so_far
        ));
        Phase::Finalizing
    } else {
        log(format!(
            "import_phase: progress {}/{} rows ({:.1}%), imported_so_far {}",
            batch_offset,
            total_rows,
            100.0 * batch_offset as f64 / total_rows as f64,
            imported_so_far
        ));
        Phase::Importing {
            batch_offset,
            imported_so_far,
        }
    };
    with_state_mut(|s| s.phase = next_phase.clone());
    Ok(next_phase)
}

async fn finalize_phase() -> Result<Phase, String> {
    log("finalize_phase: calling new ledger's finalize_migration");
    let source = with_state(|s| s.init.source_canister_id);
    let call_result: Result<(RustResult,), _> =
        ic_cdk::call(source, "finalize_migration", ()).await;
    match call_result {
        Ok((RustResult::Ok,)) => {
            log("finalize_phase: ledger Locked; transitioning to Verifying");
            with_state_mut(|s| s.phase = Phase::Verifying {
                sampled: 0,
                mismatches: 0,
            });
            Ok(with_state(|s| s.phase.clone()))
        }
        Ok((RustResult::Err(e),)) => {
            fail("Finalizing", format!("ledger.finalize_migration returned Err: {e}"))
        }
        Err((code, msg)) => fail(
            "Finalizing",
            format!("finalize_migration call failed: {code:?} {msg}"),
        ),
    }
}

async fn verify_phase() -> Result<Phase, String> {
    log("verify_phase: querying new ledger");
    let (source, snapshot) = with_state(|s| (s.init.source_canister_id, s.snapshot.clone()));

    // 1) Total supply matches.
    let (new_supply,): (Nat,) = ic_cdk::call(source, "icrc1_total_supply", ())
        .await
        .map_err(|(c, m)| format!("icrc1_total_supply on new ledger failed: {c:?} {m}"))?;
    let snapshot_supply: Nat = snapshot
        .iter()
        .fold(Nat::from(0u32), |acc, (_, b)| acc + b.clone());
    if new_supply != snapshot_supply {
        return fail(
            "Verifying",
            format!("total_supply mismatch: new={new_supply} snapshot={snapshot_supply}"),
        );
    }

    // 2) Sample 100 holders (or all if fewer) and verify each balance round-trips.
    let sample_count = std::cmp::min(100, snapshot.len());
    let step = std::cmp::max(1, snapshot.len() / sample_count.max(1));
    let mut mismatches = 0u64;
    for i in (0..snapshot.len()).step_by(step).take(sample_count) {
        let (account, expected) = &snapshot[i];
        let (actual,): (Nat,) = ic_cdk::call(source, "icrc1_balance_of", (account.clone(),))
            .await
            .map_err(|(c, m)| format!("icrc1_balance_of failed: {c:?} {m}"))?;
        if actual != *expected {
            mismatches += 1;
            log(format!(
                "verify_phase: mismatch at sample i={i} expected={expected} actual={actual}"
            ));
        }
    }
    with_state_mut(|s| {
        s.phase = Phase::Verifying {
            sampled: sample_count as u64,
            mismatches,
        }
    });
    if mismatches > 0 {
        return fail("Verifying", format!("{mismatches} sample mismatches"));
    }

    with_state_mut(|s| {
        s.phase = Phase::Done {
            snapshot_supply: snapshot_supply.clone(),
            new_supply: new_supply.clone(),
            holders: s.snapshot.len() as u64,
        };
    });
    log("verify_phase: DONE");
    Ok(with_state(|s| s.phase.clone()))
}

fn fail(stage: &str, error: String) -> Result<Phase, String> {
    log(format!("FAIL @ {stage}: {error}"));
    with_state_mut(|s| {
        s.phase = Phase::Failed {
            stage: stage.into(),
            error: error.clone(),
        };
    });
    Err(error)
}

// Candid surface — generated at build time by candid-extractor.
ic_cdk::export_candid!();
