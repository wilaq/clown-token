//! CLOWN migration orchestrator.
//!
//! Drives the migration of the existing motoko CLOWN ledger onto the dfinity
//! rust icrc-ledger via balance-snapshot reinstall. Designed so an SNS / DAO
//! can pass control of the source ledger to this canister via proposal, let
//! it execute the migration, and reclaim control afterward.
//!
//! State machine (single-threaded; reentrancy guarded by `BUSY`):
//!   Idle → SettingReadonly → (Bridging?) → Snapshotting → Installing
//!        → Importing → Finalizing → Verifying → Done
//!   any → Failed { stage, error }
//!
//! `Bridging` is OPTIONAL — only entered when the operator wired up a
//! pre-allocated archive bridge in InitArgs (`bridge_wasm_module` +
//! `bridge_canister_id`). Without that, transactions in the old motoko
//! archive are accessible only via the legacy canister directly, and the
//! new rust ledger's chain starts at index 0. With it, the orchestrator
//! freezes the source, snapshots the in-memory unarchived buffer into the
//! bridge, installs the rust ledger with `external_archives = [{bridge, 0,
//! N-1}]`, and the new chain continues at index N — so
//! `icrc3_get_blocks(K, L)` for `K < N` transparently routes through the
//! bridge to the legacy motoko archive + baked-in buffer.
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

// ---------- Bridging-phase wire types ----------
// These mirror the motoko ledger's `Transaction` (src/ICRC1/Types.mo:46-111) and
// the bridge canister's `BridgeInitArgs` (canisters/clown_archive_bridge/Bridge.mo).
// Kept byte-compatible on the wire: the orchestrator decodes
// `get_transactions(start, length)` into `LegacyGetTransactionsResponse`, takes
// the `transactions` field, and re-encodes that exact vector into the bridge's
// init args. No transformation in between — bridge type ≡ motoko type.

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct LegacyTxAccount {
    pub owner: Principal,
    pub subaccount: Option<serde_bytes::ByteBuf>,
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct LegacyMint {
    pub to: LegacyTxAccount,
    pub amount: Nat,
    pub memo: Option<serde_bytes::ByteBuf>,
    pub created_at_time: Option<u64>,
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct LegacyBurn {
    pub from: LegacyTxAccount,
    pub amount: Nat,
    pub memo: Option<serde_bytes::ByteBuf>,
    pub created_at_time: Option<u64>,
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct LegacyTransfer {
    pub from: LegacyTxAccount,
    pub to: LegacyTxAccount,
    pub amount: Nat,
    pub fee: Option<Nat>,
    pub memo: Option<serde_bytes::ByteBuf>,
    pub created_at_time: Option<u64>,
}

#[derive(CandidType, Deserialize, Serialize, Clone, Debug)]
pub struct LegacyTransaction {
    pub kind: String,
    pub mint: Option<LegacyMint>,
    pub burn: Option<LegacyBurn>,
    pub transfer: Option<LegacyTransfer>,
    pub index: Nat,
    pub timestamp: u64,
}

#[derive(CandidType, Serialize, Clone, Debug)]
struct LegacyGetTransactionsRequest {
    start: Nat,
    length: Nat,
}

/// Motoko ledger's `GetTransactionsResponse`. We ignore `archived_transactions`
/// because the orchestrator only queries `[archived_end+1, N)` — that range is
/// entirely in the source ledger's in-memory live buffer, never forwarded.
#[derive(CandidType, Deserialize, Debug)]
struct LegacyGetTransactionsResponse {
    log_length: Nat,
    first_index: Nat,
    transactions: Vec<LegacyTransaction>,
    #[serde(default)]
    archived_transactions: Vec<candid::Reserved>,
}

/// Mirrors `BridgeInitArgs` in `canisters/clown_archive_bridge/Bridge.mo`.
/// Encoded by the orchestrator + passed to `install_code` as the bridge's
/// `arg`. The bridge canister actor class header takes a single record by
/// the same name (motoko anonymous record); candid match is by field name.
#[derive(CandidType, Serialize, Clone, Debug)]
struct BridgeInitArgs {
    legacy_archive_id: Principal,
    archived_end: Nat,
    /// Global tx id held at legacy-archive position 0. Mainnet tgok4 is
    /// POSITION-indexed with offset 2001 (its first_tx was never set and
    /// global txs [0, 2000] were lost to an abandoned first archive) —
    /// measured live 2026-07-23 and re-derived at freeze time as
    /// `K - legacy.total_transactions()`.
    position_offset: Nat,
    unarchived_buffer: Vec<LegacyTransaction>,
}

/// Bridge `pull_chunk` progress reply (`Result<PullProgress, Text>` on the
/// motoko side — lowercase ok/err tags).
#[derive(CandidType, Deserialize, Debug)]
struct PullProgress {
    pulled: Nat,
    total: Nat,
    complete: bool,
}

#[derive(CandidType, Deserialize, Debug)]
enum MotokoPullResult {
    #[serde(rename = "ok")]
    Ok(PullProgress),
    #[serde(rename = "err")]
    Err(String),
}

/// Bridge `get_layout` reply.
#[derive(CandidType, Deserialize, Debug)]
struct BridgeLayout {
    legacy_archive_id: Principal,
    archived_end: Nat,
    position_offset: Nat,
    legacy_count: Nat,
    pulled: Nat,
    pull_complete: bool,
    unarchived_count: Nat,
    last_index: Nat,
}

/// The patched rust ledger's `migration_phase()` reply.
#[derive(CandidType, Deserialize, Debug, PartialEq)]
enum LedgerMigrationPhase {
    Loading,
    Locked,
}

// The motoko ledger's `get_archive` returns a candid SERVICE reference
// (actor type). candid's raw `Service` struct refuses direct use — the
// `define_service!` wrapper carries a proper (empty ⇒ width-subtyping
// accepts any) service type for decoding.
candid::define_service!(LegacyArchiveRef : {});

/// Mirrors `ExternalArchiveEntry` in the patched rust ledger
/// (`rs/ledger_suite/icrc1/ledger/src/lib.rs`). Spliced into
/// `TargetInitArgs.external_archives` so the rust ledger pre-seeds its
/// archive callback registry to delegate `[start, end]` to the bridge.
#[derive(CandidType, Serialize, Deserialize, Clone, Debug)]
pub struct ExternalArchiveEntry {
    pub canister_id: Principal,
    pub start: u64,
    pub end: u64,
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
    /// OPTIONAL: enable block-index continuity via an archive bridge canister.
    /// If `Some`, the orchestrator runs a `Bridging` phase between
    /// `SettingReadonly` and `Snapshotting` that fetches the source ledger's
    /// in-memory unarchived buffer and installs the bridge wasm with init
    /// args `{legacy_archive_id, archived_end, unarchived_buffer}`. The
    /// rust ledger is then installed with
    /// `external_archives = [{bridge, 0, N-1}]` so its block-index space
    /// starts at N instead of 0. Pre-allocate the bridge canister id off-
    /// chain (`dfx canister create clown_archive_bridge --no-wallet`) and
    /// transfer controllership to the orchestrator before kicking off the
    /// migration. If `None`, the orchestrator skips Bridging and the new
    /// rust chain starts at index 0 (legacy archive remains separate /
    /// independent).
    pub bridge_wasm_module: Option<serde_bytes::ByteBuf>,
    pub bridge_canister_id: Option<Principal>,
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
    /// Block-index continuity: when set, the rust ledger pre-seeds its
    /// archive callback registry with these external archive pointers and
    /// starts its own local chain at the cutoff (sum of range lengths).
    /// Ranges must start at 0 and be contiguous and non-overlapping.
    external_archives: Option<Vec<ExternalArchiveEntry>>,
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
    /// OPTIONAL block-index-continuity phase. Only entered when
    /// `init.bridge_wasm_module` + `init.bridge_canister_id` are set. The
    /// orchestrator pages the source ledger's in-memory unarchived buffer
    /// (`[archived_end+1, N)`), accumulates it into state, and when the
    /// fetched count matches `N - (archived_end+1)`, installs the bridge
    /// wasm with init args carrying the legacy archive id + the captured
    /// buffer. Resumable: persisted `fetched` counter survives upgrade.
    Bridging {
        fetched: u64,
    },
    /// Second half of the bridge setup: after the bridge canister is
    /// installed, the orchestrator drives its `pull_chunk` until the bridge
    /// has copied the ENTIRE legacy archive into its own stable store
    /// (verified, offset-corrected). Resumable — the authoritative progress
    /// counter lives on the bridge; `pulled` here is a status mirror.
    BridgePulling {
        pulled: u64,
    },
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
    /// Set by `set_readonly_phase` when the bridge is configured. Cached so
    /// `bridging_phase` and `install_phase` can both consume them without
    /// re-querying the source.
    bridge_chain_cutoff: Option<Nat>,         // N: total tx count at the freeze moment
    bridge_archived_end: Option<Nat>,         // K-1: last index in legacy archive (inclusive)
    bridge_legacy_archive: Option<Principal>, // tgok4-… on mainnet, mock on rehearsal
    bridge_unarchived_buffer: Vec<LegacyTransaction>, // [K, N) txs, accumulated chunk-by-chunk
    /// Global tx id at legacy-archive position 0, derived at freeze time as
    /// `K - legacy.total_transactions()` (2001 on mainnet). Passed to the
    /// bridge so it maps positions → global ids when pulling.
    bridge_position_offset: Option<Nat>,
}

impl State {
    fn new(init: InitArgs) -> Self {
        let source = init.source_canister_id;
        Self {
            init,
            phase: Phase::Idle,
            snapshot: Vec::new(),
            last_log: format!("initialized; source={}", source),
            bridge_chain_cutoff: None,
            bridge_archived_end: None,
            bridge_legacy_archive: None,
            bridge_unarchived_buffer: Vec::new(),
            bridge_position_offset: None,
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

/// Persisted shape — packed into a single tuple so pre/post round-trip is one
/// stable_save / stable_restore. Bridge fields are tail-appended (always after
/// the original four) so an orchestrator upgraded from the pre-bridge wasm
/// stable_restore would fail loudly on a missing field rather than silently
/// dropping bridge state mid-migration. (Upgrade from pre-bridge is supported:
/// stable memory layout is one tuple, candid-encoded — if the persisted blob
/// is the 4-field tuple, callers must re-init via `dfx canister install --mode
/// reinstall`; mid-bridge upgrade is not.)
type PersistedState = (
    InitArgs,
    Phase,
    Vec<(Account, Nat)>,
    String,
    Option<Nat>,             // bridge_chain_cutoff
    Option<Nat>,             // bridge_archived_end
    Option<Principal>,       // bridge_legacy_archive
    Vec<LegacyTransaction>,  // bridge_unarchived_buffer
    Option<Nat>,             // bridge_position_offset
);

#[pre_upgrade]
fn pre_upgrade() {
    let packed: PersistedState = STATE.with(|s| {
        let borrow = s.borrow();
        let state = borrow.as_ref().expect("state not initialized");
        (
            state.init.clone(),
            state.phase.clone(),
            state.snapshot.clone(),
            state.last_log.clone(),
            state.bridge_chain_cutoff.clone(),
            state.bridge_archived_end.clone(),
            state.bridge_legacy_archive,
            state.bridge_unarchived_buffer.clone(),
            state.bridge_position_offset.clone(),
        )
    });
    ic_cdk::storage::stable_save((packed,)).expect("stable_save failed");
}

#[post_upgrade]
fn post_upgrade() {
    let (packed,): (PersistedState,) =
        ic_cdk::storage::stable_restore().expect("stable_restore failed");
    let (
        init,
        phase,
        snapshot,
        last_log,
        bridge_chain_cutoff,
        bridge_archived_end,
        bridge_legacy_archive,
        bridge_unarchived_buffer,
        bridge_position_offset,
    ) = packed;
    STATE.with(|s| {
        *s.borrow_mut() = Some(State {
            init,
            phase,
            snapshot,
            last_log,
            bridge_chain_cutoff,
            bridge_archived_end,
            bridge_legacy_archive,
            bridge_unarchived_buffer,
            bridge_position_offset,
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
        Phase::Bridging { .. } => bridging_phase().await,
        Phase::BridgePulling { .. } => bridge_pulling_phase().await,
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
    // Bridging / BridgePulling / Snapshotting are abortable: nothing
    // destructive has touched the source ledger yet. Aborting from Bridging
    // discards the partially accumulated buffer; aborting from BridgePulling
    // leaves the (harmless, read-only) bridge canister partially populated —
    // a rerun reinstalls it from scratch.
    let source = with_state(|s| s.init.source_canister_id);
    let res: Result<(MotokoResult,), _> =
        ic_cdk::call(source, "set_readonly", (false,)).await;
    match res {
        Ok((MotokoResult::Ok,)) => {
            log("aborted: set_readonly(false) on source");
            with_state_mut(|s| {
                s.phase = Phase::Idle;
                s.snapshot.clear();
                s.bridge_chain_cutoff = None;
                s.bridge_archived_end = None;
                s.bridge_legacy_archive = None;
                s.bridge_unarchived_buffer.clear();
                s.bridge_position_offset = None;
            });
            Ok(())
        }
        Ok((MotokoResult::Err(e),)) => Err(format!("source rejected set_readonly: {e}")),
        Err((code, msg)) => Err(format!("call failed: {code:?} {msg}")),
    }
}

/// Recovery: map a terminal `Failed { stage }` back to the phase it failed
/// in, so the (idempotent, resumable) phase logic can retry after the
/// operator fixed the underlying cause. Progress that matters is either
/// persisted outside the phase enum (snapshot rows, bridge buffer) or
/// reconciled from the target ledger on re-entry (import batch offset), so
/// restarting a phase never double-applies anything:
///   - Bridging resumes from the persisted buffer length;
///   - BridgePulling asks the bridge for its own progress;
///   - Snapshotting restarts clean (read-only paging on a frozen ledger);
///   - Installing re-runs install_code (mode=Reinstall — idempotent);
///   - Importing reconciles batch_offset against the ledger's get_total_tx;
///   - Finalizing re-checks migration_phase (already-Locked counts as done).
#[update]
async fn reset_failed() -> Result<Phase, String> {
    assert_caller_is_controller().await?;
    let _guard = busy_lock()?;
    let phase = with_state(|s| s.phase.clone());
    let stage = match phase {
        Phase::Failed { stage, .. } => stage,
        other => return Err(format!("reset_failed: phase is {other:?}, not Failed")),
    };
    let resumed = match stage.as_str() {
        "SettingReadonly" => Phase::Idle,
        "Bridging" => Phase::Bridging {
            fetched: with_state(|s| s.bridge_unarchived_buffer.len() as u64),
        },
        "BridgePulling" => Phase::BridgePulling { pulled: 0 },
        "Snapshotting" => {
            with_state_mut(|s| s.snapshot.clear());
            Phase::Snapshotting { offset: 0, rows_so_far: 0 }
        }
        "Installing" => Phase::Installing,
        "Importing" => Phase::Importing {
            batch_offset: 0,
            imported_so_far: Nat::from(0u64),
        },
        "Finalizing" => Phase::Finalizing,
        "Verifying" => Phase::Verifying { sampled: 0, mismatches: 0 },
        other => return Err(format!("reset_failed: unknown stage '{other}'")),
    };
    with_state_mut(|s| s.phase = resumed.clone());
    log(format!("reset_failed: Failed({stage}) -> {resumed:?}"));
    Ok(resumed)
}

/// Recovery: clear a stuck BUSY flag. The flag is cleared by a Drop guard on
/// every normal exit, but a trap in a post-await slice unwinds without
/// running Drop, leaving BUSY=true committed — after which every
/// execute_phase/execute_all bounces with "already in flight". Controller-
/// only. Do NOT call while a genuine execution is still in flight.
#[update]
async fn force_unlock() -> Result<(), String> {
    assert_caller_is_controller().await?;
    BUSY.with(|b| *b.borrow_mut() = false);
    log("force_unlock: BUSY flag cleared");
    Ok(())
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
        // Transport-level failure (SysTransient, queue full, …): retryable.
        // Leave the phase as-is and surface the error; the driver re-invokes.
        Err((code, msg)) => {
            return Err(format!("set_readonly call failed (retryable): {code:?} {msg}"));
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

    // Capture the chain layout NOW, while the source is frozen — N and K and
    // legacy_archive are stable from this point forward, so any subsequent
    // bridging / installing step that needs them sees a consistent view. We
    // capture even if `bridge_canister_id.is_none()` (cheap, and lets
    // `get_status` surface the chain length to operators) but only act on it
    // when entering `Bridging`.
    let bridge_configured = with_state(|s| {
        s.init.bridge_canister_id.is_some() && s.init.bridge_wasm_module.is_some()
    });
    if bridge_configured {
        let (n,): (Nat,) = ic_cdk::call(source, "get_total_tx", ())
            .await
            .map_err(|(c, m)| format!("get_total_tx call failed: {c:?} {m}"))?;
        let (k,): (Nat,) = ic_cdk::call(source, "get_archive_stored_txs", ())
            .await
            .map_err(|(c, m)| format!("get_archive_stored_txs call failed: {c:?} {m}"))?;
        // The real motoko ledger returns a candid SERVICE reference (actor
        // type), not a bare principal — decode via the define_service!
        // wrapper (the truthful mock now returns a service type too).
        let (legacy_archive_svc,): (LegacyArchiveRef,) =
            ic_cdk::call(source, "get_archive", ())
                .await
                .map_err(|(c, m)| format!("get_archive call failed: {c:?} {m}"))?;
        let legacy_archive: Principal = legacy_archive_svc.0.principal;
        if k > n {
            return fail(
                "SettingReadonly",
                format!("chain layout invalid: archived_stored {k} > total_tx {n}"),
            );
        }
        // K can equal N (every tx already archived; no live buffer) — fine,
        // the buffer is empty and we still want the bridge to serve `[0, K-1]`.
        let archived_end = if k == Nat::from(0u64) {
            // No archive yet at the freeze moment (extreme edge: brand-new
            // ledger). Skip the bridge — there's nothing to bridge to. The
            // operator should drop bridge_canister_id and restart, since the
            // bridge install would fail validation (archived_end + 1 = 1,
            // but we'd have 0 in legacy and 0 in buffer => cutoff = 0,
            // external_archives would be empty/invalid).
            return fail(
                "SettingReadonly",
                "source has no transactions; bridge cannot serve a 0-length \
                 range. Drop bridge_canister_id / bridge_wasm_module from \
                 InitArgs and re-init for a fresh-genesis migration."
                    .into(),
            );
        } else {
            // archived_end = K - 1 (inclusive last index in legacy archive)
            k.clone() - Nat::from(1u64)
        };

        // ---- legacy archive layout probe (the "2001 offset") ----
        //
        // Mainnet tgok4 is POSITION-indexed: its `first_tx` was never set
        // (reads 0) and position 0 holds global tx id 2001 — global txs
        // [0, 2000] were lost to an abandoned first archive. Derive the
        // offset as K - total_transactions() and hand it to the bridge so
        // its pull maps positions → global ids correctly. Hard assertions:
        // first_tx must be 0 (nonzero would shift the position math) and
        // the archive cannot hold more txs than the ledger thinks are
        // archived.
        let (legacy_total,): (Nat,) =
            ic_cdk::call(legacy_archive, "total_transactions", ())
                .await
                .map_err(|(c, m)| format!("legacy total_transactions failed: {c:?} {m}"))?;
        let (legacy_first_tx,): (Nat,) =
            ic_cdk::call(legacy_archive, "get_first_tx", ())
                .await
                .map_err(|(c, m)| format!("legacy get_first_tx failed: {c:?} {m}"))?;
        if legacy_first_tx != Nat::from(0u64) {
            return fail(
                "SettingReadonly",
                format!(
                    "legacy archive {legacy_archive} has first_tx={legacy_first_tx} != 0; \
                     the position math in the bridge pull assumes first_tx == 0 — \
                     re-verify the archive layout before migrating"
                ),
            );
        }
        if legacy_total > k {
            return fail(
                "SettingReadonly",
                format!(
                    "legacy archive holds {legacy_total} txs but the ledger only \
                     counts K={k} archived — layout inconsistent"
                ),
            );
        }
        if legacy_total == Nat::from(0u64) {
            return fail(
                "SettingReadonly",
                format!("legacy archive {legacy_archive} reports 0 stored txs; nothing to bridge"),
            );
        }
        let position_offset = k.clone() - legacy_total.clone();

        with_state_mut(|s| {
            s.bridge_chain_cutoff = Some(n.clone());
            s.bridge_archived_end = Some(archived_end.clone());
            s.bridge_legacy_archive = Some(legacy_archive);
            s.bridge_position_offset = Some(position_offset.clone());
            s.bridge_unarchived_buffer.clear();
            s.phase = Phase::Bridging { fetched: 0 };
        });
        log(format!(
            "set_readonly_phase: source frozen; chain layout N={n} K={k} \
             archived_end={archived_end} legacy_archive={legacy_archive} \
             legacy_total={legacy_total} position_offset={position_offset} \
             (global ids [0, {position_offset}) are the pre-existing hole); \
             transitioning to Bridging"
        ));
    } else {
        with_state_mut(|s| {
            s.phase = Phase::Snapshotting {
                offset: 0,
                rows_so_far: 0,
            };
            s.snapshot.clear();
        });
        log("set_readonly_phase: done; source is readonly (no bridge configured)");
    }
    Ok(with_state(|s| s.phase.clone()))
}

// ===========================================================================
// Bridging — block-index-continuity phase.
//
// Runs only when InitArgs has bridge_wasm_module + bridge_canister_id set.
// Goal: stand up the archive bridge canister at `bridge_canister_id` so the
// rust ledger can pre-seed an archive callback pointing at it for the range
// `[0, N-1]`.
//
// Steps (resumable; phase persists across calls):
//   1. While `fetched < buffer_len = N - (archived_end+1)`:
//        - call source.get_transactions(archived_end+1+fetched, chunk_size)
//        - append the response's `transactions` (live buffer slice) to
//          state.bridge_unarchived_buffer
//        - bump fetched
//   2. Once the buffer is full, install_code(Reinstall) on
//      bridge_canister_id with the bridge wasm + encoded BridgeInitArgs.
//   3. Transition to Snapshotting.
// ===========================================================================

/// Max txs per `get_transactions` call to the source. Stays under motoko's
/// MAX_TRANSACTIONS_PER_REQUEST = 5_000 and gives plenty of reply-size head-
/// room (~70 B per Transaction × 1_000 ≈ 70 KB).
const BRIDGE_FETCH_CHUNK: u64 = 1_000;
/// Number of fetch chunks per `execute_phase` invocation. Same loop-bound
/// pattern as `PAGES_PER_CALL` / `IMPORT_BATCHES_PER_CALL`.
const BRIDGE_CHUNKS_PER_CALL: u64 = 4;

async fn bridging_phase() -> Result<Phase, String> {
    let (source, archived_end, cutoff_n, legacy_archive, bridge_id, bridge_wasm, position_offset) =
        with_state(|s| {
            (
                s.init.source_canister_id,
                s.bridge_archived_end.clone(),
                s.bridge_chain_cutoff.clone(),
                s.bridge_legacy_archive,
                s.init.bridge_canister_id,
                s.init.bridge_wasm_module.clone(),
                s.bridge_position_offset.clone(),
            )
        });
    let (archived_end, cutoff_n, legacy_archive, bridge_id, bridge_wasm, position_offset) = match (
        archived_end,
        cutoff_n,
        legacy_archive,
        bridge_id,
        bridge_wasm,
        position_offset,
    ) {
        (Some(a), Some(n), Some(la), Some(b), Some(w), Some(p)) => (a, n, la, b, w, p),
        _ => {
            return fail(
                "Bridging",
                "bridge layout / wasm / canister id / position offset not populated in state"
                    .into(),
            );
        }
    };

    // ---- bridge cycle preflight ----
    //
    // The bridge will be a permanent composite-query node serving [0, N-1]
    // for the life of the new ledger. Once we install_code on it, it'll
    // start burning cycles from its own balance — no income source — and
    // the only top-up path is `deposit_cycles`. If it freezes, every
    // ICRC-3 read of [0, N-1] fails opaquely (the rust ledger has no
    // fallback for archived_blocks callbacks). Hard-fail BEFORE install_code
    // if the bridge balance is suspiciously low.
    //
    // 1 T is a conservative floor — the bridge wasm is ~115 KB gzipped,
    // baseline idle cost on a 13-node subnet is ~280 K cycles/day, so 1 T
    // lasts > 9 years even with no query traffic. The runbook's recommended
    // create-time allocation is 20 T (BRIDGE_WITH_CYCLES in 02b).
    const BRIDGE_MIN_CYCLES: u128 = 1_000_000_000_000;
    let only_run_once = with_state(|s| matches!(s.phase, Phase::Bridging { fetched: 0 }));
    if only_run_once {
        let (bridge_status,) = ic_cdk::api::management_canister::main::canister_status(
            ic_cdk::api::management_canister::main::CanisterIdRecord {
                canister_id: bridge_id,
            },
        )
        .await
        .map_err(|(code, msg)| {
            format!("bridge canister_status failed: {code:?} {msg}")
        })?;
        // candid::Nat → u128. Avoid `bridge_status.cycles.to_string()` —
        // that formats with `_` separators (e.g. "19_999_994_510_000") which
        // `u128::parse` rejects. Use the inner BigUint's unformatted radix
        // string, which is just digits.
        let bridge_cycles_str = bridge_status.cycles.0.to_str_radix(10);
        let bridge_cycles: u128 = bridge_cycles_str.parse().unwrap_or(0);
        if bridge_cycles < BRIDGE_MIN_CYCLES {
            return fail(
                "Bridging",
                format!(
                    "bridge canister {} has only {bridge_cycles} cycles, \
                     below floor {BRIDGE_MIN_CYCLES}. Top up with \
                     `dfx canister deposit-cycles --network <net> {} {}` \
                     before retrying.",
                    bridge_id,
                    bridge_id,
                    BRIDGE_MIN_CYCLES,
                ),
            );
        }
        log(format!(
            "bridging_phase: bridge cycle preflight OK ({bridge_cycles} cycles, floor {BRIDGE_MIN_CYCLES})"
        ));
    }

    // first_buffer_index = archived_end + 1 = K
    let first_buffer_index = archived_end.clone() + Nat::from(1u64);
    // buffer_len = N - K   (number of live, unarchived txs at the freeze)
    let buffer_len_nat = cutoff_n.clone() - first_buffer_index.clone();
    let buffer_len: u64 = nat_to_u64_or_fail(&buffer_len_nat)
        .map_err(|e| format!("buffer length overflows u64: {e}"))?;
    // The total here is always small in practice (~1_405 on mainnet, ≤500 in
    // local rehearsal). A 64-bit cast is safe.

    let mut fetched = match with_state(|s| s.phase.clone()) {
        Phase::Bridging { fetched } => fetched,
        _ => 0,
    };

    if buffer_len == 0 {
        log(
            "bridging_phase: live buffer is empty (K == N); installing bridge \
             with empty buffer immediately",
        );
    }

    // ---- fetch loop ----
    let mut chunks_done = 0u64;
    while chunks_done < BRIDGE_CHUNKS_PER_CALL && fetched < buffer_len {
        // Defence-in-depth: re-confirm the source is still frozen each chunk.
        let (is_ro,): (bool,) = ic_cdk::call(source, "is_readonly", ())
            .await
            .map_err(|(c, m)| format!("is_readonly check failed: {c:?} {m}"))?;
        if !is_ro {
            return fail(
                "Bridging",
                "source is not read-only mid-bridging-fetch".into(),
            );
        }

        let want = std::cmp::min(BRIDGE_FETCH_CHUNK, buffer_len - fetched);
        let start = first_buffer_index.clone() + Nat::from(fetched);
        let req = LegacyGetTransactionsRequest {
            start: start.clone(),
            length: Nat::from(want),
        };
        let resp: Result<(LegacyGetTransactionsResponse,), _> =
            ic_cdk::call(source, "get_transactions", (req,)).await;
        let (page,) = match resp {
            Ok(p) => p,
            // Transport-level failure: retryable — progress up to here is
            // already persisted in the phase counter + buffer.
            Err((code, msg)) => {
                return Err(format!(
                    "source.get_transactions failed at start={start} (retryable): {code:?} {msg}"
                ));
            }
        };
        let received = page.transactions.len() as u64;
        if received == 0 {
            // The source returned zero rows for a range that should be live —
            // either log_length lied or the buffer is corrupt. Fail loud.
            return fail(
                "Bridging",
                format!(
                    "source returned 0 transactions for start={start} length={want} \
                     (buffer_len={buffer_len}, fetched={fetched}); aborting"
                ),
            );
        }
        if received > want {
            return fail(
                "Bridging",
                format!(
                    "source over-delivered: asked for {want}, got {received} at start={start}"
                ),
            );
        }
        // Validate the first index matches what we asked — the motoko ledger
        // returns `first_index` so we can cross-check.
        let expected_first = start.clone();
        if page.first_index != expected_first {
            return fail(
                "Bridging",
                format!(
                    "source returned first_index={} but we asked for start={}",
                    page.first_index, expected_first
                ),
            );
        }
        with_state_mut(|s| {
            s.bridge_unarchived_buffer.extend(page.transactions);
        });
        fetched += received;
        chunks_done += 1;
        with_state_mut(|s| s.phase = Phase::Bridging { fetched });
    }

    if fetched < buffer_len {
        log(format!(
            "bridging_phase: fetched {}/{} buffered txs ({:.1}%), \
             chunks_this_call={}",
            fetched,
            buffer_len,
            100.0 * fetched as f64 / buffer_len.max(1) as f64,
            chunks_done,
        ));
        return Ok(with_state(|s| s.phase.clone()));
    }

    // ---- buffer complete: sanity, then install_code the bridge ----
    let total_buffered = with_state(|s| s.bridge_unarchived_buffer.len() as u64);
    if total_buffered != buffer_len {
        return fail(
            "Bridging",
            format!(
                "buffer_len mismatch: state has {total_buffered} txs but \
                 N-K={buffer_len}"
            ),
        );
    }

    let bridge_init = BridgeInitArgs {
        legacy_archive_id: legacy_archive,
        archived_end: archived_end.clone(),
        position_offset: position_offset.clone(),
        unarchived_buffer: with_state(|s| s.bridge_unarchived_buffer.clone()),
    };
    let encoded = candid::encode_one(&bridge_init)
        .map_err(|e| format!("encode BridgeInitArgs failed: {e}"))?;
    log(format!(
        "bridging_phase: installing bridge {bridge_id} (wasm {} B + init {} B; \
         archived_end={archived_end}, position_offset={position_offset}, \
         unarchived_buffer={total_buffered} txs)",
        bridge_wasm.len(),
        encoded.len(),
    ));
    let install_args = InstallCodeArgument {
        mode: CanisterInstallMode::Reinstall,
        canister_id: bridge_id,
        wasm_module: bridge_wasm.into_vec(),
        arg: encoded,
    };
    match ic_cdk::api::management_canister::main::install_code(install_args).await {
        Ok(()) => {
            log("bridging_phase: bridge install_code succeeded; transitioning to BridgePulling");
            with_state_mut(|s| {
                s.phase = Phase::BridgePulling { pulled: 0 };
                // Keep bridge_unarchived_buffer in state for now — it makes
                // post-mortem diffing easy, and stable memory has room. (At
                // most ~280 KB for mainnet CLOWN.) Cleared on abort.
            });
            Ok(with_state(|s| s.phase.clone()))
        }
        // install_code is mode=Reinstall — idempotent, so a transport-level
        // failure is retryable (re-entering Bridging with fetched==buffer_len
        // skips straight back here).
        Err((code, msg)) => Err(format!(
            "bridge install_code failed (retryable): {code:?} {msg}"
        )),
    }
}

/// Max pull_chunk rounds per execute_phase invocation. Each bridge-side call
/// pulls up to 4 × 1000 txs, so one orchestrator round moves ≤ 32k txs;
/// mainnet's ~234k legacy txs complete in ~8 rounds (the off-chain driver
/// loops execute_phase).
const BRIDGE_PULL_ROUNDS_PER_CALL: u64 = 8;

async fn bridge_pulling_phase() -> Result<Phase, String> {
    let (bridge_id, cutoff_n) = with_state(|s| (s.init.bridge_canister_id, s.bridge_chain_cutoff.clone()));
    let (bridge_id, cutoff_n) = match (bridge_id, cutoff_n) {
        (Some(b), Some(n)) => (b, n),
        _ => {
            return fail(
                "BridgePulling",
                "bridge canister id / chain cutoff not populated in state".into(),
            );
        }
    };

    let mut rounds = 0u64;
    loop {
        let resp: Result<(MotokoPullResult,), _> =
            ic_cdk::call(bridge_id, "pull_chunk", ()).await;
        let progress = match resp {
            Ok((MotokoPullResult::Ok(p),)) => p,
            // Logical error from the bridge (index mismatch, short archive):
            // the history mapping is wrong — do NOT proceed.
            Ok((MotokoPullResult::Err(e),)) => {
                return fail("BridgePulling", format!("bridge.pull_chunk: {e}"));
            }
            // Transport-level failure: retryable; the bridge tracks its own
            // progress so nothing is lost.
            Err((code, msg)) => {
                return Err(format!("pull_chunk call failed (retryable): {code:?} {msg}"));
            }
        };
        let pulled = nat_to_u64_or_fail(&progress.pulled)?;
        with_state_mut(|s| s.phase = Phase::BridgePulling { pulled });
        if progress.complete {
            break;
        }
        rounds += 1;
        if rounds >= BRIDGE_PULL_ROUNDS_PER_CALL {
            log(format!(
                "bridge_pulling_phase: progress {}/{} legacy txs pulled",
                progress.pulled, progress.total
            ));
            return Ok(with_state(|s| s.phase.clone()));
        }
    }

    // ---- pull complete: verify the bridge's declared layout ----
    let (layout,): (BridgeLayout,) = ic_cdk::call(bridge_id, "get_layout", ())
        .await
        .map_err(|(c, m)| format!("bridge get_layout failed (retryable): {c:?} {m}"))?;
    if !layout.pull_complete {
        return fail(
            "BridgePulling",
            format!(
                "bridge reports pull_complete=false after complete pull \
                 (pulled={} legacy_count={})",
                layout.pulled, layout.legacy_count
            ),
        );
    }
    let expected_last = cutoff_n.clone() - Nat::from(1u64);
    if layout.last_index != expected_last {
        return fail(
            "BridgePulling",
            format!(
                "bridge last_index={} but expected N-1={expected_last}",
                layout.last_index
            ),
        );
    }
    log(format!(
        "bridge_pulling_phase: complete — bridge serves [0, {}] locally \
         (hole [0, {}), legacy copy {} txs, buffer {} txs); transitioning to Snapshotting",
        layout.last_index, layout.position_offset, layout.legacy_count, layout.unarchived_count
    ));
    with_state_mut(|s| {
        s.phase = Phase::Snapshotting {
            offset: 0,
            rows_so_far: 0,
        };
        s.snapshot.clear();
    });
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

    let (source, wasm, template, snapshot, bridge_id, bridge_cutoff) = with_state(|s| {
        (
            s.init.source_canister_id,
            s.init.target_wasm_module.clone(),
            s.init.target_init_template.clone(),
            s.snapshot.clone(),
            s.init.bridge_canister_id,
            s.bridge_chain_cutoff.clone(),
        )
    });

    let holders = snapshot.len() as u64;

    // ---- archive cycle preflight ----
    //
    // The rust ledger refuses to spawn an archive node if
    // `archive_options.cycles_for_archive_creation` is below
    // MIN_CYCLES_FOR_ARCHIVE_CREATION = 4.5 T on application subnets
    // (rs/ledger_suite/common/ledger_canister_core/src/archive.rs:349). The
    // failure happens lazily, the first time archive_blocks fires post-
    // migration — by which point the ledger is already Locked and
    // archive_options is immutable (no UpgradeArgs field). Fail loudly here,
    // before the destructive install_code, so the operator can bump
    // ARCHIVE_CYCLES in their 02b invocation and retry.
    const MIN_CYCLES_FOR_ARCHIVE_CREATION: u64 = 4_500_000_000_000;
    if template.archive_options.cycles_for_archive_creation.unwrap_or(0)
        < MIN_CYCLES_FOR_ARCHIVE_CREATION
    {
        return fail(
            "Installing",
            format!(
                "archive_options.cycles_for_archive_creation = {} is below the \
                 rust ledger's MIN_CYCLES_FOR_ARCHIVE_CREATION ({}). The first \
                 archive auto-spawn post-migration would trap; archive_options \
                 is immutable post-finalize so this is unfixable post-install. \
                 Set ARCHIVE_CYCLES=5000000000000 in 02b and retry.",
                template
                    .archive_options
                    .cycles_for_archive_creation
                    .unwrap_or(0),
                MIN_CYCLES_FOR_ARCHIVE_CREATION,
            ),
        );
    }

    // ---- cycle preflights (orchestrator self + target ledger) ----
    //
    // Everything from here on is destructive; running out of cycles mid-
    // import would stall the migration with the ledger paused and partially
    // imported (recoverable via reset_failed/reconciliation, but avoidable).
    // (a) The orchestrator itself must have comfortable messaging headroom.
    // (b) The ledger canister must hold enough cycles for its first archive
    //     auto-spawn post-migration (it pays cycles_for_archive_creation
    //     from its OWN balance) plus a margin.
    const ORCH_MIN_CYCLES: u128 = 1_000_000_000_000; // 1 T
    let self_cycles = ic_cdk::api::canister_balance128();
    if self_cycles < ORCH_MIN_CYCLES {
        return fail(
            "Installing",
            format!(
                "orchestrator has only {self_cycles} cycles, below the {ORCH_MIN_CYCLES} \
                 floor. Top up the orchestrator before the destructive install."
            ),
        );
    }
    let (ledger_status,) = ic_cdk::api::management_canister::main::canister_status(
        ic_cdk::api::management_canister::main::CanisterIdRecord { canister_id: source },
    )
    .await
    .map_err(|(c, m)| format!("ledger canister_status failed (retryable): {c:?} {m}"))?;
    let ledger_cycles: u128 = ledger_status.cycles.0.to_str_radix(10).parse().unwrap_or(0);
    let ledger_floor: u128 = template
        .archive_options
        .cycles_for_archive_creation
        .unwrap_or(0) as u128
        + 1_000_000_000_000; // archive spawn + 1 T margin
    if ledger_cycles < ledger_floor {
        return fail(
            "Installing",
            format!(
                "ledger canister {source} has {ledger_cycles} cycles, below the \
                 {ledger_floor} floor (cycles_for_archive_creation + 1T margin). \
                 Top it up (`dfx canister deposit-cycles`) before installing."
            ),
        );
    }

    // ---- block-index-continuity splice ----
    //
    // If the bridge is configured AND populated, hand the rust ledger an
    // `external_archives` pointer covering `[0, N-1]`, pointing at the bridge
    // canister we installed in Bridging. The rust ledger's pre-seed splice
    // (clown_custom_queries.patch in /tmp/dfinity-ic) populates
    // `archive.nodes`, `archive.nodes_block_ranges`, and
    // `archive.num_archived_blocks = N` so the first local block is at
    // index N. Hash chain restarts at N with `phash = null` (documented).
    let external_archives: Option<Vec<ExternalArchiveEntry>> =
        match (bridge_id, bridge_cutoff.clone()) {
            (Some(bridge), Some(cutoff)) if cutoff > Nat::from(0u64) => {
                let end_u64 = nat_to_u64_or_fail(&(cutoff.clone() - Nat::from(1u64)))?;
                Some(vec![ExternalArchiveEntry {
                    canister_id: bridge,
                    start: 0,
                    end: end_u64,
                }])
            }
            _ => None,
        };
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
        external_archives: external_archives.clone(),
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
        // Transport-level failure: retryable. Reinstall is idempotent and no
        // import has happened yet — even if this attempt actually committed,
        // re-running it just reinstalls the same empty+paused ledger.
        Err((code, msg)) => Err(format!("install_code failed (retryable): {code:?} {msg}")),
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

    // ---- reconcile against the ledger (exactly-once import) ----
    //
    // Each import_balances entry emits exactly one mint block, and batches
    // are atomic on the ledger side (mid-batch failures trap → full batch
    // rollback). So the number of rows the ledger has actually committed is
    // `get_total_tx - base`, where base is the pre-import chain length (N
    // with the bridge splice, 0 without). Adopting that as batch_offset
    // heals every failure mode — including the "batch committed but the
    // reply was lost" case, where a naive retry from the stale offset would
    // re-mint the batch (fresh created_at_time ⇒ no dedup ⇒ double-mint ⇒
    // finalize_migration permanently failing its supply gate).
    let base = with_state(|s| s.bridge_chain_cutoff.clone()).unwrap_or_else(|| Nat::from(0u64));
    let (chain_len,): (Nat,) = ic_cdk::call(source, "get_total_tx", ())
        .await
        .map_err(|(c, m)| format!("get_total_tx on new ledger failed (retryable): {c:?} {m}"))?;
    if chain_len < base {
        return fail(
            "Importing",
            format!("ledger chain length {chain_len} < expected base {base}"),
        );
    }
    let committed_rows = nat_to_u64_or_fail(&(chain_len.clone() - base.clone()))?;
    if committed_rows > total_rows {
        return fail(
            "Importing",
            format!(
                "ledger has {committed_rows} minted rows but the snapshot only \
                 holds {total_rows} — more mints than we ever sent"
            ),
        );
    }
    if committed_rows != batch_offset {
        log(format!(
            "import_phase: reconciled batch_offset {batch_offset} -> {committed_rows} \
             from ledger chain length (base={base})"
        ));
        batch_offset = committed_rows;
        imported_so_far = snapshot[..batch_offset as usize]
            .iter()
            .map(|(_, n)| n.clone())
            .fold(Nat::from(0u64), |acc, n| acc + n);
        with_state_mut(|s| {
            s.phase = Phase::Importing {
                batch_offset,
                imported_so_far: imported_so_far.clone(),
            }
        });
    }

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
                // Persist after EVERY batch so a transport failure on the
                // next one can't roll the counter back past committed work.
                let imp = imported_so_far.clone();
                with_state_mut(|s| {
                    s.phase = Phase::Importing {
                        batch_offset,
                        imported_so_far: imp,
                    }
                });
            }
            Ok((RustResult::Err(e),)) => {
                return fail(
                    "Importing",
                    format!("ledger.import_balances returned Err: {e}"),
                );
            }
            // Transport-level failure: retryable — the reconciliation at the
            // top of this function re-derives the true offset next round.
            Err((code, msg)) => {
                return Err(format!(
                    "import_balances call failed (retryable): {code:?} {msg}"
                ));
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

    // Retry-safety: if a previous finalize committed but its reply was lost,
    // the ledger is already Locked and a re-send returns Err("not in Loading
    // phase"). Check the ledger's own migration_phase first — Locked means
    // finalize already happened; just move on.
    let (ledger_phase,): (LedgerMigrationPhase,) =
        ic_cdk::call(source, "migration_phase", ())
            .await
            .map_err(|(c, m)| format!("migration_phase query failed (retryable): {c:?} {m}"))?;
    if ledger_phase == LedgerMigrationPhase::Locked {
        log("finalize_phase: ledger already Locked; transitioning to Verifying");
        with_state_mut(|s| s.phase = Phase::Verifying { sampled: 0, mismatches: 0 });
        return Ok(with_state(|s| s.phase.clone()));
    }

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
        // Logical rejection (supply-gate mismatch etc.) — genuinely fatal.
        Ok((RustResult::Err(e),)) => {
            fail("Finalizing", format!("ledger.finalize_migration returned Err: {e}"))
        }
        // Transport-level failure: retryable — the Locked check above makes
        // the retry safe even if this attempt actually committed.
        Err((code, msg)) => Err(format!(
            "finalize_migration call failed (retryable): {code:?} {msg}"
        )),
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

    // 2) Sample 100 holders (or all if fewer) and verify each balance round-
    // trips. Index by `k * len / sample_count` for k in [0, sample_count) —
    // this spreads samples evenly across the full snapshot regardless of the
    // ratio. Previous `(0..len).step_by(len/n).take(n)` lost the tail at
    // non-multiple sizes (e.g. len=150, sample_count=100, step=1 → sampled
    // [0..100), missing 50 holders at the end).
    let sample_count = std::cmp::min(100, snapshot.len());
    let mut mismatches = 0u64;
    let len = snapshot.len();
    for k in 0..sample_count {
        let i = k * len / sample_count;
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

    // 3) If the bridge was used, verify the rust ledger's local chain starts
    //    at N. icrc3_get_blocks([{start=0, length=1}]) on the new ledger
    //    should return `log_length = N + holders` and one BlockWithId whose
    //    `id = 0` arrives via the bridge's `archived_blocks` callback. We
    //    check the cheap log_length part here (single query, no walk); the
    //    full three-tier walk lives in scripts/11_verify_post_migration.mjs
    //    where we can iterate cleanly off-canister.
    let bridge_cutoff = with_state(|s| s.bridge_chain_cutoff.clone());
    if let Some(cutoff) = bridge_cutoff {
        let req = vec![LegacyGetTransactionsRequest {
            start: Nat::from(0u64),
            length: Nat::from(0u64),
        }];
        // The rust ledger's icrc3_get_blocks accepts vec<GetBlocksArg> with
        // the same {start; length} shape as motoko's GetTransactionsRequest,
        // so we can reuse the type for the wire call.
        let result: Result<(Icrc3GetBlocksReply,), _> =
            ic_cdk::call(source, "icrc3_get_blocks", (req,)).await;
        match result {
            Ok((reply,)) => {
                let expected_chain_length =
                    cutoff.clone() + Nat::from(snapshot.len() as u64);
                if reply.log_length != expected_chain_length {
                    return fail(
                        "Verifying",
                        format!(
                            "icrc3_get_blocks log_length={} but expected \
                             N+holders={expected_chain_length} \
                             (cutoff_N={cutoff}, holders={})",
                            reply.log_length,
                            snapshot.len(),
                        ),
                    );
                }
                log(format!(
                    "verify_phase: bridge chain check OK: log_length={}",
                    reply.log_length
                ));
            }
            // Transport-level failure: retryable (verify is read-only).
            Err((code, msg)) => {
                return Err(format!(
                    "icrc3_get_blocks failed (retryable): {code:?} {msg}"
                ));
            }
        }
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

/// Minimal shape of the rust ledger's `icrc3_get_blocks` reply — we only read
/// `log_length` here; the bridge-walk assertions live in the harness where
/// they can drive the full archived_blocks callback chain.
#[derive(CandidType, Deserialize, Debug)]
struct Icrc3GetBlocksReply {
    log_length: Nat,
    #[serde(default)]
    blocks: Vec<candid::Reserved>,
    #[serde(default)]
    archived_blocks: Vec<candid::Reserved>,
}

/// Convert a candid Nat to u64. Used at the external_archives splice and the
/// bridging-phase length math, where ranges are bounded by reasonable mainnet
/// txn counts (CLOWN: ~233 k). Returns Err if the Nat overflows u64.
fn nat_to_u64_or_fail(n: &Nat) -> Result<u64, String> {
    let digits = n.0.to_u64_digits();
    match digits.len() {
        0 => Ok(0),
        1 => Ok(digits[0]),
        _ => Err(format!("Nat {n} overflows u64")),
    }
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
