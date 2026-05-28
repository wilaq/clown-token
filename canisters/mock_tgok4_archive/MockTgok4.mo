/// Mock of the production motoko CLOWN archive canister
/// (`tgok4-haaaa-aaaal-ajl2a-cai` on mainnet). Used ONLY by
/// `scripts/15_synthetic_history_rehearsal.sh` to stand up a 2 500-tx history
/// the bridge can composite-query through, without paying for 2 500 real
/// transfers on the source motoko ledger.
///
/// Surface kept minimal: only the one method the bridge forwards to.

import Array "mo:base/Array";
import T "Types";

shared (_install) persistent actor class MockTgok4(
    init : { transactions : [T.Transaction] }
) {
    transient let TXS : [T.Transaction] = init.transactions;

    public shared query func get_transactions(req : T.GetTransactionsRequest) : async T.TransactionRange {
        let n : Nat = TXS.size();
        if (req.start >= n) { return { transactions = [] } };
        let upto : Nat = if (req.start + req.length > n) { n } else { req.start + req.length };
        var out : [T.Transaction] = [];
        var i : Nat = req.start;
        while (i < upto) {
            out := Array.append(out, [TXS[i]]);
            i += 1;
        };
        { transactions = out };
    };

    public shared query func total_transactions() : async Nat {
        TXS.size();
    };
};
