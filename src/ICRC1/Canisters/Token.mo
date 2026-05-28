import Array "mo:base/Array";
import Iter "mo:base/Iter";
import Option "mo:base/Option";
import Time "mo:base/Time";
import Nat "mo:base/Nat";
import Principal "mo:base/Principal";
import Result "mo:base/Result";

import ExperimentalCycles "mo:base/ExperimentalCycles";

import SB "mo:StableBuffer/StableBuffer";

import ICRC1 "..";
import Archive "Archive";

shared ({ caller = _owner }) persistent actor class Token(
    init_args : ICRC1.TokenInitArgs
) : async ICRC1.FullInterface {

    // Init-only: consumed by ICRC1.init below, never referenced again.
    transient let icrc1_args : ICRC1.InitArgs = {
        init_args with minting_account = Option.get(
            init_args.minting_account,
            {
                owner = _owner;
                subaccount = null;
            },
        );
        migration_exporters = Option.get(init_args.migration_exporters, []);
    };

    stable let token = ICRC1.init(icrc1_args);

    // Migration control state — top-level stable vars (NOT inside `token`) so
    // that an SNS upgrade adding them is upgrade-safe (top-level stable vars
    // with initializers get their default when a prior version lacked them).
    stable var _migration_readonly : Bool = false;
    stable var _migration_controller : ?Principal = init_args.migration_controller;
    /// Principals additionally authorized to call list_balances / count_balances
    /// (audit / cross-check). They CANNOT call set_readonly. Set at install
    /// time by SNS proposal #1; updated on subsequent upgrades that supply a
    /// non-null `migration_exporters` field.
    stable var _migration_exporters : [Principal] = Option.get(init_args.migration_exporters, []);

    /// Functions for the ICRC1 token standard
    public shared query func icrc1_name() : async Text {
        ICRC1.name(token);
    };

    public shared query func icrc1_symbol() : async Text {
        ICRC1.symbol(token);
    };

    public shared query func icrc1_decimals() : async Nat8 {
        ICRC1.decimals(token);
    };

    public shared query func icrc1_fee() : async ICRC1.Balance {
        ICRC1.fee(token);
    };

    public shared query func icrc1_metadata() : async [ICRC1.MetaDatum] {
        ICRC1.metadata(token);
    };

    public shared query func icrc1_total_supply() : async ICRC1.Balance {
        ICRC1.total_supply(token);
    };

    public shared query func icrc1_minting_account() : async ?ICRC1.Account {
        ?ICRC1.minting_account(token);
    };

    public shared query func icrc1_balance_of(args : ICRC1.Account) : async ICRC1.Balance {
        ICRC1.balance_of(token, args);
    };

    public shared query func icrc1_supported_standards() : async [ICRC1.SupportedStandard] {
        ICRC1.supported_standards(token);
    };

    public shared ({ caller }) func icrc1_transfer(args : ICRC1.TransferArgs) : async ICRC1.TransferResult {
        if (_migration_readonly) return #Err(#TemporarilyUnavailable);
        await* ICRC1.transfer(token, args, caller);
    };

    public shared ({ caller }) func mint(args : ICRC1.Mint) : async ICRC1.TransferResult {
        return #Err(
            #GenericError {
                error_code = 401;
                message = "Unauthorized: Minting is not allowed.";
            }
        );
    };

    public shared ({ caller }) func burn(args : ICRC1.BurnArgs) : async ICRC1.TransferResult {
        if (_migration_readonly) return #Err(#TemporarilyUnavailable);
        await* ICRC1.burn(token, args, caller);
    };

    public shared ({ caller }) func set_name(name : Text) : async ICRC1.SetTextParameterResult {
        await* ICRC1.set_name(token, name, caller);
    };

    public shared ({ caller }) func set_symbol(symbol : Text) : async ICRC1.SetTextParameterResult {
        await* ICRC1.set_symbol(token, symbol, caller);
    };

    public shared ({ caller }) func set_logo(logo : Text) : async ICRC1.SetTextParameterResult {
        await* ICRC1.set_logo(token, logo, caller);
    };

    public shared ({ caller }) func set_fee(fee : ICRC1.Balance) : async ICRC1.SetBalanceParameterResult {
        await* ICRC1.set_fee(token, fee, caller);
    };

    public shared ({ caller }) func set_decimals(decimals : Nat8) : async ICRC1.SetNat8ParameterResult {
        await* ICRC1.set_decimals(token, decimals, caller);
    };

    public shared ({ caller }) func set_min_burn_amount(min_burn_amount : ICRC1.Balance) : async ICRC1.SetBalanceParameterResult {
        await* ICRC1.set_min_burn_amount(token, min_burn_amount, caller);
    };

    public shared ({ caller }) func set_minting_account(minting_account : Text) : async ICRC1.SetAccountParameterResult {
        await* ICRC1.set_minting_account(token, minting_account, caller);
    };

    public shared query func min_burn_amount() : async ICRC1.Balance {
        ICRC1.min_burn_amount(token);
    };

    public shared query func get_archive() : async ICRC1.ArchiveInterface {
        ICRC1.get_archive(token);
    };

    public shared query ({ caller }) func get_total_tx() : async Nat {
        ICRC1.total_transactions(token);
    };

    public shared query ({ caller }) func get_archive_stored_txs() : async Nat {
        ICRC1.get_archive_stored_txs(token);
    };

    // Functions for integration with the rosetta standard
    public shared query func get_transactions(req : ICRC1.GetTransactionsRequest) : async ICRC1.GetTransactionsResponse {
        ICRC1.get_transactions(token, req);
    };

    // Additional functions not included in the ICRC1 standard
    public shared func get_transaction(i : ICRC1.TxIndex) : async ?ICRC1.Transaction {
        await* ICRC1.get_transaction(token, i);
    };

    // Deposit cycles into this canister.
    public shared func deposit_cycles() : async () {
        let amount = ExperimentalCycles.available();
        let accepted = ExperimentalCycles.accept(amount);
        assert (accepted == amount);
    };

    // On SNS-driven upgrade, accept the new `migration_controller` if the
    // upgrade args supplied one. A null value leaves the existing value
    // unchanged so accidental upgrades without args don't disable the
    // migration endpoints. On first install this hook is a no-op because
    // ICRC1.init already populated `_migration_controller` from init_args.
    system func postupgrade() {
        // On an SNS-driven upgrade, accept a new migration_controller / list of
        // migration_exporters from the upgrade args. A null value for either
        // leaves the existing value unchanged so an accidental upgrade without
        // args doesn't disable the endpoints. The read-only flag persists
        // across upgrades untouched.
        switch (init_args.migration_controller) {
            case (?p) { _migration_controller := ?p };
            case (null) {};
        };
        switch (init_args.migration_exporters) {
            case (?xs) { _migration_exporters := xs };
            case (null) {};
        };
    };

    // ---------- migration endpoints ----------
    //
    // Gated on the top-level `_migration_controller` principal for set_readonly,
    // and `is_export_authorized` (controller OR any exporter) for list_balances
    // / count_balances. With everything unset, the endpoints return empty / 0.

    private func is_migration_controller(caller : Principal) : Bool {
        switch (_migration_controller) {
            case (?p) Principal.equal(p, caller);
            case (null) false;
        };
    };

    /// Controller OR any audit exporter. Used to gate read-only export.
    private func is_export_authorized(caller : Principal) : Bool {
        if (is_migration_controller(caller)) return true;
        for (p in _migration_exporters.vals()) {
            if (Principal.equal(p, caller)) { return true };
        };
        false;
    };

    /// Toggle the read-only gate. While read-only, `icrc1_transfer` and `burn`
    /// reject with `TemporarilyUnavailable` (mint is already disabled).
    public shared ({ caller }) func set_readonly(value : Bool) : async Result.Result<(), Text> {
        if (not is_migration_controller(caller)) {
            return #err("Unauthorized: only the migration controller may call set_readonly");
        };
        _migration_readonly := value;
        #ok();
    };

    /// True iff the ledger is rejecting mutating calls.
    public shared query func is_readonly() : async Bool {
        _migration_readonly;
    };

    /// Paginated balance export for migration snapshotting / audit. Caller must
    /// be the migration_controller or in migration_exporters; otherwise an
    /// empty page is returned (queries cannot trap meaningfully). Server
    /// clamps `limit` to MAX_PAGE_ROWS (5000) regardless of caller value —
    /// keeps a single page well under the IC reply ceiling. Use `next_offset`
    /// to drive pagination (None = done); use `total` to size + progress-report.
    public shared query ({ caller }) func list_balances(
        start : Nat,
        limit : Nat,
    ) : async ICRC1.ListBalancesPage {
        if (not is_export_authorized(caller)) {
            return { entries = []; total = 0; next_offset = null };
        };
        ICRC1.list_balances(token, start, limit);
    };

    /// O(n) count of accounts with `balance > 0` — what list_balances would
    /// yield in total. Same export-authorized gate as list_balances. Lets
    /// SNS voters see "this proposal will export N holders" before voting.
    public shared query ({ caller }) func count_balances() : async Nat {
        if (not is_export_authorized(caller)) { return 0 };
        ICRC1.count_balances(token);
    };

    /// Public read of the configured migration controller principal so the
    /// SNS / DAO can verify the upgrade-time argument.
    public shared query func get_migration_controller() : async ?Principal {
        _migration_controller;
    };

    /// Public read of the configured audit exporters. Lets SNS voters verify
    /// the upgrade-time argument before approving proposal #1.
    public shared query func get_migration_exporters() : async [Principal] {
        _migration_exporters;
    };

    // ---------- end migration endpoints ----------
};
