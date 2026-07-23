/// Mock of the production motoko CLOWN ledger
/// (`iwv6l-6iaaa-aaaal-ajjjq-cai` on mainnet), used by
/// `scripts/15_synthetic_history_rehearsal.sh` to stand up a synthetic
/// 3 000-tx chain (2 500 in the mock archive + 500 in this canister's live
/// buffer) and a small holder set, without paying for thousands of real
/// transfers.
///
/// Surface is restricted to what the migration orchestrator queries during
/// `SettingReadonly` and `Bridging` (plus the standard ICRC-1 metadata
/// queries `02b_deploy_orchestrator.mjs` mirrors). All other ICRC-1 / ICRC-2
/// methods are intentionally absent — this canister is REINSTALLED with the
/// rust ledger wasm during the orchestrator's Installing phase, so no
/// post-install surface is needed.
///
/// Auth model: NONE. Anyone can call set_readonly. This is a rehearsal-only
/// canister; never deploy to mainnet.

import Principal "mo:base/Principal";
import Array "mo:base/Array";
import T "Types";

shared (_install) persistent actor class MockSource(
    init : {
        /// The synthetic LIVE BUFFER: txs at indices `[archived_end+1, total_tx)`.
        /// The orchestrator's Bridging phase pages these out via
        /// `get_transactions` and bakes them into the bridge.
        live_buffer : [T.Transaction];
        /// Last index in the mock tgok4 archive. `total_tx = archived_end + 1 + |live_buffer|`.
        archived_end : Nat;
        /// Principal of the mock tgok4 archive canister.
        legacy_archive : Principal;
        /// Synthetic holders (account, balance). `icrc1_total_supply = sum`.
        balances : [(T.Account, Nat)];
        token_symbol : Text;
        token_name : Text;
        transfer_fee : Nat;
        decimals : Nat8;
        metadata : [(Text, T.MetadataValue)];
    }
) {
    transient let BUFFER : [T.Transaction] = init.live_buffer;
    transient let ARCHIVED_END : Nat = init.archived_end;
    transient let UNARCHIVED_FIRST : Nat = ARCHIVED_END + 1;
    transient let TOTAL_TX : Nat = UNARCHIVED_FIRST + BUFFER.size();
    transient let LEGACY_ARCHIVE : Principal = init.legacy_archive;
    transient let BALANCES : [(T.Account, Nat)] = init.balances;

    var readonly : Bool = false;

    // ---------- readonly gate ----------

    public shared func set_readonly(v : Bool) : async T.Result {
        readonly := v;
        #ok;
    };
    public shared query func is_readonly() : async Bool { readonly };

    // ---------- chain layout ----------

    public shared query func get_total_tx() : async Nat { TOTAL_TX };
    public shared query func get_archive_stored_txs() : async Nat { UNARCHIVED_FIRST };
    // Truthful to the real ledger: get_archive returns a SERVICE reference
    // (motoko actor type), not a bare principal — the orchestrator decodes
    // it as candid::types::reference::Service.
    public shared query func get_archive() : async actor {} {
        actor (Principal.toText(LEGACY_ARCHIVE)) : actor {};
    };

    public shared query func get_transactions(req : T.GetTransactionsRequest) : async T.GetTransactionsResponse {
        // The orchestrator only ever queries [UNARCHIVED_FIRST, TOTAL_TX). For
        // anything below that, return an empty inline `transactions` array
        // (the real motoko ledger would forward to the archive via
        // `archived_transactions`, but the orchestrator doesn't read that
        // field during bridging, so we keep it simple).
        if (req.start >= TOTAL_TX) {
            return {
                log_length = TOTAL_TX;
                first_index = req.start;
                transactions = [];
                archived_transactions = [];
            };
        };
        let from : Nat = if (req.start < UNARCHIVED_FIRST) { UNARCHIVED_FIRST } else { req.start };
        let upto : Nat = if (req.start + req.length > TOTAL_TX) { TOTAL_TX } else { req.start + req.length };
        if (from >= upto) {
            return {
                log_length = TOTAL_TX;
                first_index = req.start;
                transactions = [];
                archived_transactions = [];
            };
        };
        var out : [T.Transaction] = [];
        var i : Nat = from;
        while (i < upto) {
            let buf_idx : Nat = i - UNARCHIVED_FIRST;
            out := Array.append(out, [BUFFER[buf_idx]]);
            i += 1;
        };
        {
            log_length = TOTAL_TX;
            first_index = from;
            transactions = out;
            archived_transactions = [];
        };
    };

    // ---------- ICRC-1 metadata (what 02b_deploy_orchestrator queries) ----------

    public shared query func icrc1_symbol() : async Text { init.token_symbol };
    public shared query func icrc1_name() : async Text { init.token_name };
    public shared query func icrc1_fee() : async Nat { init.transfer_fee };
    public shared query func icrc1_decimals() : async Nat8 { init.decimals };
    public shared query func icrc1_metadata() : async [(Text, T.MetadataValue)] {
        init.metadata;
    };

    public shared query func icrc1_total_supply() : async Nat {
        var sum : Nat = 0;
        for ((_, b) in BALANCES.vals()) { sum += b };
        sum;
    };

    public shared query func icrc1_balance_of(a : T.Account) : async Nat {
        for ((acct, bal) in BALANCES.vals()) {
            if (acct.owner == a.owner and acct.subaccount == a.subaccount) {
                return bal;
            };
        };
        0;
    };

    // ---------- list_balances pagination (matches migration-endpoints shape) ----------

    public shared query func list_balances(offset : Nat, length : Nat) : async T.ListBalancesPage {
        let n : Nat = BALANCES.size();
        if (offset >= n) {
            return { entries = []; total = n; next_offset = null };
        };
        let upto : Nat = if (offset + length > n) { n } else { offset + length };
        var out : [(T.Account, Nat)] = [];
        var i : Nat = offset;
        while (i < upto) {
            out := Array.append(out, [BALANCES[i]]);
            i += 1;
        };
        let next : ?Nat = if (upto < n) { ?upto } else { null };
        { entries = out; total = n; next_offset = next };
    };

    public shared query func count_balances() : async Nat { BALANCES.size() };
};
