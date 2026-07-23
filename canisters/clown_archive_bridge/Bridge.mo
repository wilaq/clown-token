/// CLOWN archive bridge — serves the historical CLOWN transactions
/// `[0, N-1]` to the new rust ICRC ledger's clients, from its OWN stable
/// store, as a plain-query ICRC-3 archive node.
///
/// Design (v2 — self-contained store):
/// The mainnet legacy archive (`tgok4-haaaa-aaaal-ajl2a-cai`) is
/// POSITION-indexed with `global tx id = position + position_offset`
/// (measured offset 2001 on mainnet: its `first_tx` was never set, and
/// global txs `[0, position_offset-1]` are in no known canister — a
/// permanent hole). Forwarding queries to it at read time would (a) serve
/// wrong txs unless offset-corrected, (b) force `icrc3_get_blocks` to be a
/// composite query, which replicated (on-chain) callers like an index
/// canister cannot call, and (c) leave a live cycles dependency.
///
/// So instead, after install the migration orchestrator drives `pull_chunk`
/// until the bridge has copied the ENTIRE legacy archive into its own
/// stable store — pulling by POSITION in bucket-aligned chunks (start at
/// multiples of 1000, the legacy BUCKET_SIZE, which sidesteps the legacy
/// archive's single-bucket over-read bug) and verifying every returned
/// `tx.index == position + position_offset`. From then on every read is
/// local:
///
///   - `[0, position_offset-1]`   → the pre-existing hole; served empty.
///   - `[position_offset, archived_end]` → stable store (pulled copy).
///   - `[archived_end+1, last_index]`    → orchestrator-baked live buffer
///     (empty when the source was flushed pre-migration).
///   - past `last_index`          → empty (out of range).
///
/// Served surfaces (all PLAIN queries — no inter-canister calls):
///   - `icrc3_get_blocks`   — ICRC-3 archive callback (vec GetBlocksArg).
///   - `get_transactions`   — the rust ledger's ICRC-1 QueryArchiveFn shape.
///   - `get_blocks`         — the rust ledger's QueryBlockArchiveFn shape.
///
/// After the pull completes the bridge never calls anyone; tgok4 stays
/// alive, untouched, as the provenance source of truth.

import Principal "mo:base/Principal";
import Nat "mo:base/Nat";
import Nat64 "mo:base/Nat64";
import Array "mo:base/Array";
import Buffer "mo:base/Buffer";
import Result "mo:base/Result";
import ExperimentalCycles "mo:base/ExperimentalCycles";
import T "Types";

shared (install) persistent actor class ClownArchiveBridge(
    init : {
        /// The legacy motoko archive canister (`tgok4-…` on mainnet, a mock
        /// in the rehearsal). Pulled from once via `pull_chunk`; never
        /// called at serve time.
        legacy_archive_id : Principal;
        /// Inclusive last global index the source ledger considers archived
        /// (K-1). Indices `[position_offset, archived_end]` live in the
        /// legacy archive; `[0, position_offset-1]` are the hole.
        archived_end : Nat;
        /// Global tx id held at legacy-archive position 0. Mainnet: 2001
        /// (measured 2026-07-23; the orchestrator re-derives it at freeze
        /// time as K - legacy.total_transactions()). 0 = no offset.
        position_offset : Nat;
        /// Indices `[archived_end + 1, archived_end + |buffer|]` — the txs
        /// the motoko ledger still held in memory at the migration moment.
        /// Empty when the source was `flush_archive`d first (the intended
        /// mainnet path).
        unarchived_buffer : [T.Transaction];
    }
) {

    type LegacyArchive = actor {
        get_transactions : shared query (T.GetTransactionsRequest) -> async T.TransactionRange;
    };

    // ---------- install-time layout (immutable after install) ----------

    transient let LEGACY : LegacyArchive = actor (Principal.toText(init.legacy_archive_id)) : LegacyArchive;
    transient let ARCHIVED_END : Nat = init.archived_end;            // last global index in legacy archive (inclusive)
    transient let POSITION_OFFSET : Nat = init.position_offset;      // global id at legacy position 0
    transient let UNARCHIVED : [T.Transaction] = init.unarchived_buffer;
    transient let UNARCHIVED_FIRST : Nat = ARCHIVED_END + 1;         // first index served from baked-in buffer
    transient let LAST_INDEX : Nat = ARCHIVED_END + UNARCHIVED.size(); // inclusive last index this bridge covers

    /// Number of txs the legacy archive actually holds (positions
    /// `[0, LEGACY_COUNT-1]` = global ids `[POSITION_OFFSET, ARCHIVED_END]`).
    transient let LEGACY_COUNT : Nat = ARCHIVED_END + 1 - POSITION_OFFSET;

    /// Legacy archive bucket size — pulls are aligned to this so the legacy
    /// `get_transactions` single-bucket slice math returns exact ranges.
    transient let PULL_CHUNK : Nat = 1_000;
    /// Chunks per `pull_chunk` call; bounds per-message work.
    transient let PULL_CHUNKS_PER_CALL : Nat = 4;

    /// Per-response clamp for icrc3_get_blocks. Matches the rust ledger's
    /// MAX_BLOCKS_PER_RESPONSE ballpark; ~250 B per block keeps replies tiny.
    transient let MAX_BLOCKS : Nat = 100;
    /// Per-response clamp for the get_transactions / get_blocks shims. The
    /// legacy archive served up to 1000; index canisters page within that.
    transient let MAX_TXS : Nat = 1_000;

    // ---------- pulled copy of the legacy archive (stable) ----------

    /// store[p] holds the tx at legacy position p (global id p + POSITION_OFFSET).
    var store : [var ?T.Transaction] = Array.init<?T.Transaction>(LEGACY_COUNT, null);
    /// Next legacy position to pull; == LEGACY_COUNT when complete.
    var pulled : Nat = 0;

    func pull_complete() : Bool { pulled >= LEGACY_COUNT };

    /// Copy the next chunk(s) of the legacy archive into the stable store.
    /// Driven by the migration orchestrator (the installer) right after
    /// install; also callable by any controller. Idempotent + resumable —
    /// re-invoke until `complete = true`. Verifies every pulled tx sits at
    /// the expected global index; a mismatch aborts loudly (the migration
    /// must not proceed on top of a mis-mapped history).
    public shared ({ caller }) func pull_chunk() : async Result.Result<T.PullProgress, Text> {
        if (caller != install.caller and not Principal.isController(caller)) {
            return #err("pull_chunk: caller is not the installer or a controller");
        };
        var chunks : Nat = 0;
        while (chunks < PULL_CHUNKS_PER_CALL and not pull_complete()) {
            let want : Nat = Nat.min(PULL_CHUNK, LEGACY_COUNT - pulled);
            // POSITION-space request. `pulled` stays bucket-aligned (we
            // always advance by exactly `want`), so the legacy slice math is
            // exact; even if it over-reads, we take exactly `want` verified
            // rows from the front.
            let resp : T.TransactionRange = await LEGACY.get_transactions({
                start = pulled;
                length = want;
            });
            var got : Nat = 0;
            label rows for (tx in resp.transactions.vals()) {
                if (got >= want) { break rows }; // defensive: legacy over-read
                let expected : Nat = POSITION_OFFSET + pulled + got;
                if (tx.index != expected) {
                    return #err(
                        "pull_chunk: index mismatch at position " # Nat.toText(pulled + got)
                        # ": legacy returned tx.index=" # Nat.toText(tx.index)
                        # " expected=" # Nat.toText(expected)
                        # " (position_offset=" # Nat.toText(POSITION_OFFSET) # ")"
                    );
                };
                store[pulled + got] := ?tx;
                got += 1;
            };
            if (got == 0) {
                return #err(
                    "pull_chunk: legacy archive returned 0 txs at position "
                    # Nat.toText(pulled) # " (want " # Nat.toText(want)
                    # ", legacy_count " # Nat.toText(LEGACY_COUNT) # ")"
                );
            };
            pulled += got;
            chunks += 1;
        };
        #ok({ pulled = pulled; total = LEGACY_COUNT; complete = pull_complete() });
    };

    // ---------- lookup ----------

    /// Global id → tx, or null for the hole / unpulled / out-of-range.
    func lookup(g : Nat) : ?T.Transaction {
        if (g < POSITION_OFFSET) { return null }; // pre-existing hole [0, offset-1]
        if (g <= ARCHIVED_END) { return store[g - POSITION_OFFSET] };
        let bidx : Nat = g - UNARCHIVED_FIRST;
        if (bidx < UNARCHIVED.size()) { return ?UNARCHIVED[bidx] };
        null;
    };

    // ---------- public surface ----------

    /// Accept cycles from anyone — community top-up path once controllership
    /// is handed over. (Post-pull the bridge makes no calls, so burn rate is
    /// just idle + query load.)
    public shared func wallet_receive() : async { accepted : Nat64 } {
        let available = ExperimentalCycles.available();
        let accepted = ExperimentalCycles.accept<system>(available);
        { accepted = Nat64.fromNat(accepted) };
    };

    /// Pretend to be a "full" archive node. The rust ledger's `node_and_capacity`
    /// helper reads `nodes.last()` and calls `remaining_capacity` on it to
    /// decide whether to reuse or spawn a new node. Returning 0 makes it
    /// spawn a fresh standard archive for post-migration blocks and never
    /// `append_blocks` to us. MUST be nat64 on the wire (the rust caller
    /// decodes `(u64,)`).
    public shared query func remaining_capacity() : async Nat64 { 0 : Nat64 };

    /// Layout introspection so voters / wallets / the orchestrator can see
    /// what range this bridge serves and whether the pull is complete.
    public shared query func get_layout() : async {
        legacy_archive_id : Principal;
        archived_end : Nat;
        position_offset : Nat;
        legacy_count : Nat;
        pulled : Nat;
        pull_complete : Bool;
        unarchived_count : Nat;
        last_index : Nat;
    } {
        {
            legacy_archive_id = init.legacy_archive_id;
            archived_end = ARCHIVED_END;
            position_offset = POSITION_OFFSET;
            legacy_count = LEGACY_COUNT;
            pulled = pulled;
            pull_complete = pull_complete();
            unarchived_count = UNARCHIVED.size();
            last_index = LAST_INDEX;
        };
    };

    /// ICRC-3 archive callback. PLAIN query (serves from the local store) —
    /// callable by off-chain clients AND replicated on-chain callers (index
    /// canisters), and matches the mode the rust ledger declares for its
    /// archived_blocks callbacks.
    public shared query func icrc3_get_blocks(args : [T.GetBlocksArg]) : async T.GetBlocksResult {
        let collected = Buffer.Buffer<T.BlockWithId>(MAX_BLOCKS);
        var remaining : Nat = MAX_BLOCKS;

        label argLoop for (a in args.vals()) {
            if (remaining == 0) { break argLoop };
            var g : Nat = a.start;
            let upto : Nat = if (a.start + a.length > LAST_INDEX + 1) { LAST_INDEX + 1 } else { a.start + a.length };
            label walk while (g < upto and remaining > 0) {
                switch (lookup(g)) {
                    case (?tx) {
                        collected.add({ id = g; block = blockValue(tx) });
                        remaining -= 1;
                    };
                    case null {}; // hole or unpulled — skip, id simply absent
                };
                g += 1;
            };
        };

        {
            log_length = LAST_INDEX + 1;
            blocks = Buffer.toArray(collected);
            archived_blocks = []; // terminal hop for these indices
        };
    };

    /// The rust ledger's ICRC-1 `get_transactions` redirect (QueryArchiveFn):
    /// `(record {start; length}) -> (record {transactions : vec Transaction})`.
    /// `start` is a GLOBAL tx index. Serves a contiguous prefix of the
    /// requested range; ids inside the hole return nothing (the range simply
    /// starts at the first resolvable index).
    public shared query func get_transactions(req : T.GetTransactionsRequest) : async T.RustTransactionRange {
        let out = Buffer.Buffer<T.RustTransaction>(Nat.min(req.length, MAX_TXS));
        var g : Nat = req.start;
        let upto : Nat = if (req.start + req.length > LAST_INDEX + 1) { LAST_INDEX + 1 } else { req.start + req.length };
        label walk while (g < upto and out.size() < MAX_TXS) {
            switch (lookup(g)) {
                case (?tx) { out.add(toRustTx(tx)) };
                case null {};
            };
            g += 1;
        };
        { transactions = Buffer.toArray(out) };
    };

    /// The rust ledger's legacy `get_blocks` redirect (QueryBlockArchiveFn):
    /// `(record {start; length}) -> (record {blocks : vec Value})`.
    public shared query func get_blocks(args : T.GetBlocksArg) : async T.BlockRange {
        let out = Buffer.Buffer<T.ICRC3Value>(Nat.min(args.length, MAX_TXS));
        var g : Nat = args.start;
        let upto : Nat = if (args.start + args.length > LAST_INDEX + 1) { LAST_INDEX + 1 } else { args.start + args.length };
        label walk while (g < upto and out.size() < MAX_TXS) {
            switch (lookup(g)) {
                case (?tx) { out.add(blockValue(tx)) };
                case null {};
            };
            g += 1;
        };
        { blocks = Buffer.toArray(out) };
    };

    // ---------- translate motoko Transaction → rust ICRC-1 Transaction ----------

    func toRustTx(tx : T.Transaction) : T.RustTransaction {
        let kind : Text = if (tx.kind == "MINT") { "mint" }
                          else if (tx.kind == "BURN") { "burn" }
                          else if (tx.kind == "TRANSFER") { "transfer" }
                          else { tx.kind };
        {
            kind = kind;
            timestamp = tx.timestamp;
            mint = switch (tx.mint) {
                case (?m) { ?{ to = m.to; memo = m.memo; created_at_time = m.created_at_time; amount = m.amount; fee = null } };
                case null { null };
            };
            burn = switch (tx.burn) {
                case (?b) { ?{ from = b.from; memo = b.memo; created_at_time = b.created_at_time; amount = b.amount; spender = null; fee = null } };
                case null { null };
            };
            transfer = switch (tx.transfer) {
                case (?t) { ?{ to = t.to; fee = t.fee; from = t.from; memo = t.memo; created_at_time = t.created_at_time; amount = t.amount; spender = null } };
                case null { null };
            };
            approve = null;
            fee_collector = null;
        };
    };

    // ---------- translate motoko Transaction → ICRC-3 block Value ----------

    /// ICRC-3 canonical Account is an Array of byte blobs: `[owner]` or
    /// `[owner, subaccount]` — matches the rust ledger's CompactAccount and
    /// the generic_value_predicate::is_account validator every indexer /
    /// Rosetta gateway decodes through.
    func accountToValue(a : T.Account) : T.ICRC3Value {
        let owner : T.ICRC3Value = #Blob(Principal.toBlob(a.owner));
        switch (a.subaccount) {
            case (?b) { #Array([owner, #Blob(b)]) };
            case null { #Array([owner]) };  // 1-element array, NOT [owner, []]
        };
    };

    /// Optional fields (memo, ts, fee) are OMITTED from the Map when absent —
    /// matching the rust ledger's skip_serializing_if on every optional
    /// ICRC-3 tx field. Validators expect the typed value or no key at all.
    func mintTx(m : T.Mint) : T.ICRC3Value {
        let buf = Buffer.Buffer<(Text, T.ICRC3Value)>(5);
        buf.add(("op", #Text("mint")));
        buf.add(("to", accountToValue(m.to)));
        buf.add(("amt", #Nat(m.amount)));
        switch (m.memo) { case (?b) { buf.add(("memo", #Blob(b))) }; case null {} };
        switch (m.created_at_time) {
            case (?n) { buf.add(("ts", #Nat(Nat64.toNat(n)))) };
            case null {};
        };
        #Map(Buffer.toArray(buf));
    };

    func burnTx(b : T.Burn) : T.ICRC3Value {
        let buf = Buffer.Buffer<(Text, T.ICRC3Value)>(5);
        buf.add(("op", #Text("burn")));
        buf.add(("from", accountToValue(b.from)));
        buf.add(("amt", #Nat(b.amount)));
        switch (b.memo) { case (?bl) { buf.add(("memo", #Blob(bl))) }; case null {} };
        switch (b.created_at_time) {
            case (?n) { buf.add(("ts", #Nat(Nat64.toNat(n)))) };
            case null {};
        };
        #Map(Buffer.toArray(buf));
    };

    func transferTx(t : T.Transfer) : T.ICRC3Value {
        let buf = Buffer.Buffer<(Text, T.ICRC3Value)>(7);
        buf.add(("op", #Text("xfer")));
        buf.add(("from", accountToValue(t.from)));
        buf.add(("to", accountToValue(t.to)));
        buf.add(("amt", #Nat(t.amount)));
        switch (t.fee) { case (?n) { buf.add(("fee", #Nat(n))) }; case null {} };
        switch (t.memo) { case (?bl) { buf.add(("memo", #Blob(bl))) }; case null {} };
        switch (t.created_at_time) {
            case (?n) { buf.add(("ts", #Nat(Nat64.toNat(n)))) };
            case null {};
        };
        #Map(Buffer.toArray(buf));
    };

    /// Translate a motoko Transaction to an ICRC-3 block Value. Unknown
    /// `kind` values degrade to an "unknown" op block carrying the raw kind
    /// string — one malformed legacy row can't break the whole bridge.
    /// `phash` deliberately omitted: the legacy archive has no ICRC-3 hash
    /// chain; the new ledger's chain starts at the first post-migration
    /// block (documented in MIGRATION_RUNBOOK.md).
    func blockValue(tx : T.Transaction) : T.ICRC3Value {
        let btype : Text = if (tx.kind == "MINT") { "1mint" }
                           else if (tx.kind == "BURN") { "1burn" }
                           else if (tx.kind == "TRANSFER") { "1xfer" }
                           else { "unknown" };

        let inner : T.ICRC3Value = switch (tx.mint, tx.burn, tx.transfer) {
            case (?m, _, _) { mintTx(m) };
            case (_, ?b, _) { burnTx(b) };
            case (_, _, ?t) { transferTx(t) };
            case _ {
                #Map([
                    ("op", #Text("unknown")),
                    ("kind_raw", #Text(tx.kind)),
                ]);
            };
        };

        let blockBuf = Buffer.Buffer<(Text, T.ICRC3Value)>(3);
        blockBuf.add(("btype", #Text(btype)));
        blockBuf.add(("ts", #Nat(Nat64.toNat(tx.timestamp))));
        blockBuf.add(("tx", inner));
        #Map(Buffer.toArray(blockBuf));
    };
};
