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

shared ({ caller = _owner }) actor class Token(
    init_args : ICRC1.TokenInitArgs
) : async ICRC1.FullInterface {

    let icrc1_args : ICRC1.InitArgs = {
        init_args with minting_account = Option.get(
            init_args.minting_account,
            {
                owner = _owner;
                subaccount = null;
            },
        );
    };

    stable let token = ICRC1.init(icrc1_args);

    // Migration control state — top-level stable vars (NOT inside `token`) so
    // that an SNS upgrade adding them is upgrade-safe.
    stable var _migration_readonly : Bool = false;
    stable var _migration_controller : ?Principal = init_args.migration_controller;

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
        // On an SNS-driven upgrade, accept a new migration_controller from the
        // upgrade args. A null value leaves the existing value unchanged so an
        // accidental upgrade without args doesn't disable the endpoints. The
        // read-only flag persists across upgrades untouched.
        switch (init_args.migration_controller) {
            case (?p) { _migration_controller := ?p };
            case (null) {};
        };
    };

    // ---------- migration endpoints ----------
    //
    // Reads (list_balances, count_balances) are PUBLIC — anyone can pull the
    // balance set. set_readonly is restricted to a fixed, auditable set of
    // principals defined below.

    /// Audit-friendly: the set of principals that may pause the ledger
    /// (set_readonly). Voters reading the source see exactly who can flip
    /// the read-only flag:
    ///
    /// - LAUNCH_PRINCIPAL: the launch identity. Operational pause for
    ///   immediate incident response.
    /// - EXTRA_PAUSE_PRINCIPAL: an additional trusted operational principal.
    /// - Any current controller (Principal.isController): typically the SNS
    ///   root + SNS governance; pause via SNS proposal. Tracks controllers
    ///   dynamically, so if the SNS rotates them no upgrade is needed.
    /// - _migration_controller: an upgrade-arg-supplied principal (the
    ///   orchestrator). Lets it call set_readonly(true) as part of the
    ///   on-chain migration.
    private let LAUNCH_PRINCIPAL = Principal.fromText("odoge-dr36c-i3lls-orjen-eapnp-now2f-dj63m-3bdcd-nztox-5gvzy-sqe");
    private let EXTRA_PAUSE_PRINCIPAL = Principal.fromText("p2hgp-sncny-sb7r3-tczaj-aawx7-6ry3s-gzgtm-c5zqd-tb2ie-qnznp-yqe");

    private func is_migration_controller(caller : Principal) : Bool {
        switch (_migration_controller) {
            case (?p) Principal.equal(p, caller);
            case (null) false;
        };
    };

    private func is_pause_authorized(caller : Principal) : Bool {
        Principal.equal(caller, LAUNCH_PRINCIPAL)
        or Principal.equal(caller, EXTRA_PAUSE_PRINCIPAL)
        or Principal.isController(caller)
        or is_migration_controller(caller);
    };

    /// Toggle the read-only gate. While read-only, `icrc1_transfer` and `burn`
    /// reject with `TemporarilyUnavailable` (mint is already disabled).
    /// Auth: caller must be in the hardcoded pause-authorized set
    /// (see `is_pause_authorized` above).
    public shared ({ caller }) func set_readonly(value : Bool) : async Result.Result<(), Text> {
        if (not is_pause_authorized(caller)) {
            return #err("Unauthorized: caller is not in the pause-authorized set (launch / SNS / orchestrator / extra-pause)");
        };
        _migration_readonly := value;
        #ok();
    };

    /// True iff the ledger is rejecting mutating calls.
    public shared query func is_readonly() : async Bool {
        _migration_readonly;
    };

    /// PUBLIC paginated balance export — anyone can pull (mainnet ledger
    /// balances are already enumerable via tx history). Server clamps `limit`
    /// to MAX_PAGE_ROWS (5000) regardless of caller value, keeping a single
    /// page well under the IC reply ceiling. Use `next_offset` to drive
    /// pagination (None = done); use `total` to size + progress-report.
    public shared query func list_balances(
        start : Nat,
        limit : Nat,
    ) : async ICRC1.ListBalancesPage {
        ICRC1.list_balances(token, start, limit);
    };

    /// PUBLIC O(n) count of accounts with `balance > 0`. One-call holder
    /// visibility — anyone can read.
    public shared query func count_balances() : async Nat {
        ICRC1.count_balances(token);
    };

    /// Public read of the configured migration controller principal so the
    /// SNS / DAO can verify the upgrade-time argument.
    public shared query func get_migration_controller() : async ?Principal {
        _migration_controller;
    };

    /// Public read of the HARDCODED pause-authorized principals so voters /
    /// users can verify the on-chain set matches what they read in the source.
    /// Note: anyone passing `Principal.isController(caller)` is also allowed
    /// (queried from the IC at call time, not stored here), and
    /// `_migration_controller` if set via upgrade args.
    public shared query func get_pause_authorized() : async {
        hardcoded : [Principal];
        migration_controller : ?Principal;
    } {
        {
            hardcoded = [LAUNCH_PRINCIPAL, EXTRA_PAUSE_PRINCIPAL];
            migration_controller = _migration_controller;
        };
    };

    // ---------- end migration endpoints ----------
};
