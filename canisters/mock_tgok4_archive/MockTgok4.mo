/// Mock of the production motoko CLOWN archive canister
/// (`tgok4-haaaa-aaaal-ajl2a-cai` on mainnet). Used ONLY by
/// `scripts/15_synthetic_history_rehearsal.sh`.
///
/// TRUTHFUL to the measured mainnet behaviour (probed 2026-07-23):
///   - POSITION-indexed: position p holds the tx whose global id is
///     `p + position_offset` (mainnet offset = 2001; global txs
///     [0, offset-1] were lost to an abandoned first archive and exist in
///     no canister). The init `transactions` vector is stored by position.
///   - `get_first_tx()` returns 0 — the deployed archive's `first_tx` was
///     never set, which is exactly WHY the offset leaks to callers.
///   - `get_transactions` replicates the deployed Archive.mo bucket walk
///     INCLUDING its single-bucket over-read bug: a request starting in
///     bucket >= 1 returns rows to the END of that bucket regardless of the
///     requested length (Archive.mo:270 passes the GLOBAL end offset as
///     fromArraySlice's local end index, which then clamps to bucket size).
///     The bridge's bucket-aligned pull sidesteps it; a truthful mock makes
///     sure the rehearsal would catch any non-aligned consumer.
///
/// Surface: the three methods the bridge/orchestrator touch.

import Array "mo:base/Array";
import Nat "mo:base/Nat";
import Buffer "mo:base/Buffer";
import T "Types";

shared (_install) persistent actor class MockTgok4(
    init : { transactions : [T.Transaction] }
) {
    transient let TXS : [T.Transaction] = init.transactions; // by POSITION

    transient let BUCKET_SIZE : Nat = 1_000;
    transient let MAX_TXS_LENGTH : Nat = 1_000;
    transient let MAX_TRANSACTIONS_PER_REQUEST : Nat = 5_000;

    /// Deployed tgok4 reads 0 (never set) — replicated faithfully.
    public shared query func get_first_tx() : async Nat { 0 };

    public shared query func total_transactions() : async Nat {
        TXS.size();
    };

    /// Faithful replica of the deployed Archive.mo `get_transactions`
    /// (bucketed walk, first_tx = 0 so start_off == req.start), including
    /// the single-bucket over-read: for the start bucket the slice end is
    /// `min(bucket.size, GLOBAL end)` — correct only in bucket 0.
    public shared query func get_transactions(req : T.GetTransactionsRequest) : async T.TransactionRange {
        let n : Nat = TXS.size();
        let length_min : Nat = Nat.min(MAX_TXS_LENGTH, req.length);
        let start_off : Nat = req.start; // first_tx = 0
        let end : Nat = start_off + length_min;
        let start_bucket : Nat = start_off / BUCKET_SIZE;
        let end_bucket : Nat = (Nat.min(end, n) / BUCKET_SIZE) + 1;

        let out = Buffer.Buffer<T.Transaction>(length_min);
        label walk for (b in Array.tabulate<Nat>(end_bucket - start_bucket, func i = start_bucket + i).vals()) {
            let bucket_lo : Nat = b * BUCKET_SIZE;
            if (bucket_lo >= n) { break walk };
            let bucket_hi : Nat = Nat.min(bucket_lo + BUCKET_SIZE, n); // exclusive
            let bucket_size : Nat = bucket_hi - bucket_lo;
            // local slice bounds within this bucket, per the deployed logic:
            var lo : Nat = 0;
            var hi : Nat = bucket_size;
            if (b == start_bucket) {
                lo := start_off % BUCKET_SIZE;
                hi := Nat.min(bucket_size, end); // BUG replicated: `end` is GLOBAL
            } else if (b + 1 == end_bucket) {
                hi := Nat.min(bucket_size, end % BUCKET_SIZE);
            };
            var i : Nat = lo;
            while (i < hi and out.size() < MAX_TRANSACTIONS_PER_REQUEST) {
                out.add(TXS[bucket_lo + i]);
                i += 1;
            };
        };
        { transactions = Buffer.toArray(out) };
    };
};
