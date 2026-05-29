/// CLOWN archive bridge — exposes the historical motoko archive
/// (`tgok4-haaaa-aaaal-ajl2a-cai` on mainnet) + the unarchived live buffer
/// captured by the migration orchestrator at the migration moment, as an
/// ICRC-3 archive node that the new rust ICRC ledger pre-seeds into its
/// callback registry.
///
/// Routes per request `{start; length}`:
///   - `[start, min(end, archived_end+1))` → forward to the legacy archive's
///     `get_transactions` (composite query), translate each motoko
///     `Transaction` into an ICRC-3 `Block` (a Map with `phash` omitted,
///     lowercased `btype`, the operation as a nested `Map`).
///   - `[archived_end+1, min(end, last_index+1))` → serve from the
///     orchestrator-supplied `unarchived_buffer` baked into install args.
///   - anything past `last_index` → empty (out of range; rust ledger only
///     points at us for `[0, last_index]`).
///
/// This is a READ-ONLY canister; no append / write methods exposed.

import Principal "mo:base/Principal";
import Nat "mo:base/Nat";
import Nat64 "mo:base/Nat64";
import Buffer "mo:base/Buffer";
import ExperimentalCycles "mo:base/ExperimentalCycles";
import T "Types";

shared (_install) persistent actor class ClownArchiveBridge(
    init : {
        /// The legacy motoko archive canister (`tgok4-…` on mainnet, a mock
        /// in the rehearsal). The bridge holds an actor reference and
        /// composite-queries `get_transactions` on it for indices `<=
        /// archived_end`.
        legacy_archive_id : Principal;
        /// Inclusive last index covered by `legacy_archive_id`. Indices
        /// `[0, archived_end]` resolve via the legacy archive.
        archived_end : Nat;
        /// Indices `[archived_end + 1, archived_end + 1 + |buffer|)`, i.e.
        /// the txs the motoko ledger held in its in-memory buffer at the
        /// migration moment. The orchestrator captures these via
        /// `get_transactions` on the source ledger *before* `install_code`
        /// reinstall and bakes them in here.
        unarchived_buffer : [T.Transaction];
    }
) {

    // The real motoko archive (`tgok4-…` and the rehearsal mock) declares
    // `get_transactions` as a `query`, not composite query. From inside our
    // own composite query `icrc3_get_blocks`, we can `await` a query just
    // fine — composite queries are allowed to invoke regular queries.
    type LegacyArchive = actor {
        get_transactions : shared query (T.GetTransactionsRequest) -> async T.TransactionRange;
    };

    // ---------- install-time state (immutable after install) ----------

    transient let LEGACY : LegacyArchive = actor (Principal.toText(init.legacy_archive_id)) : LegacyArchive;
    transient let ARCHIVED_END : Nat = init.archived_end;          // last index in legacy archive (inclusive)
    transient let UNARCHIVED : [T.Transaction] = init.unarchived_buffer;
    transient let UNARCHIVED_FIRST : Nat = ARCHIVED_END + 1;         // first index served from baked-in buffer
    transient let LAST_INDEX : Nat = ARCHIVED_END + UNARCHIVED.size(); // inclusive last index this bridge knows about

    /// Per-page server clamp. The IC reply ceiling is ~2 MB; at ~250 B per
    /// translated block this caps a single response under ~50 KB which is
    /// well within budget. Stricter than the rust ledger's
    /// MAX_BLOCKS_PER_RESPONSE (100), so any sane forward fits.
    transient let MAX_BLOCKS : Nat = 100;

    // ---------- public surface ----------

    /// Accept cycles from anyone. The bridge serves composite-query traffic
    /// for the life of the new ledger — once controllership is blackholed or
    /// handed to the SNS, the only programmatic top-up path is
    /// `deposit_cycles` from a controller, OR community deposits via this
    /// endpoint. Single line, zero state change, no auth required —
    /// classical IC wallet pattern (cycles are a non-spammable resource).
    public shared func wallet_receive() : async { accepted : Nat64 } {
        let available = ExperimentalCycles.available();
        let accepted = ExperimentalCycles.accept<system>(available);
        { accepted = Nat64.fromNat(accepted) };
    };

    /// Pretend to be a "full" archive node. The rust ledger's `node_and_capacity`
    /// helper (ledger_canister_core/src/archive.rs:524-583) reads
    /// `nodes.last()` and calls `remaining_capacity` on it to decide whether
    /// to reuse or spawn a new node. We pre-seeded `archive.nodes` with this
    /// bridge canister id, so the FIRST time the rust ledger wants to archive
    /// local blocks, it calls `remaining_capacity` on us. Returning 0 tells
    /// it "this node is full" → spawn a fresh one to handle the
    /// post-migration blocks. Subsequent archive_blocks calls find the
    /// newly-spawned canister at `nodes.last()` and bypass us entirely. The
    /// rust ledger therefore never tries to `append_blocks` to the bridge
    /// (which we don't implement), and the spawned archive picks up at the
    /// correct index immediately after `archived_end`.
    ///
    /// MUST return `nat64`, not `nat`: the rust ledger's archive caller
    /// expects `(u64,)` on the wire (rs/ledger_suite/icrc1/archive/archive.did:129
    /// — `remaining_capacity : () -> (nat64) query`). A motoko `Nat` would
    /// decode as a candid `nat` (variable-length leb128) and the rust
    /// decoder would reject it, leaving the spawn path silently failing.
    public shared query func remaining_capacity() : async Nat64 { 0 : Nat64 };

    /// Layout introspection so SNS voters / wallets can see what range this
    /// bridge serves without reading the source.
    public shared query func get_layout() : async {
        legacy_archive_id : Principal;
        archived_end : Nat;
        unarchived_count : Nat;
        last_index : Nat;
    } {
        {
            legacy_archive_id = init.legacy_archive_id;
            archived_end = ARCHIVED_END;
            unarchived_count = UNARCHIVED.size();
            last_index = LAST_INDEX;
        };
    };

    /// ICRC-3 archive callback. Routes per the doc-comment at the top.
    /// Composite query so we can forward to the legacy archive's own query.
    public shared composite query func icrc3_get_blocks(args : [T.GetBlocksArg]) : async T.GetBlocksResult {
        // `Buffer.Buffer` grows amortised O(1) per push; the previous
        // `Array.append` per block was O(n²) in the response size.
        let collected = Buffer.Buffer<T.BlockWithId>(MAX_BLOCKS);
        var remaining : Nat = MAX_BLOCKS;

        label argLoop for (a in args.vals()) {
            if (remaining == 0) { break argLoop };
            let start : Nat = a.start;
            let length : Nat = a.length;
            // Ignore anything past the last index we cover. The rust ledger
            // should never ask us for higher indices, but be defensive.
            if (start > LAST_INDEX) { continue argLoop };
            let upto : Nat = if (start + length > LAST_INDEX + 1) { LAST_INDEX + 1 } else { start + length };
            if (upto <= start) { continue argLoop };

            // ----- segment A: [start, min(upto, ARCHIVED_END+1)) from legacy -----
            if (start <= ARCHIVED_END) {
                let arch_upto : Nat = if (upto > ARCHIVED_END + 1) { ARCHIVED_END + 1 } else { upto };
                let want : Nat = arch_upto - start;
                let take : Nat = if (want > remaining) { remaining } else { want };
                if (take > 0) {
                    let resp : T.TransactionRange = await LEGACY.get_transactions({
                        start = start;
                        length = take;
                    });
                    var got : Nat = 0;
                    for (tx in resp.transactions.vals()) {
                        collected.add(translate(tx));
                        got += 1;
                    };
                    // Decrement by ACTUALLY-returned blocks, not requested
                    // `take` — a short read (legacy under-delivers) shouldn't
                    // burn the rest of our budget.
                    if (remaining < got) { remaining := 0 } else { remaining -= got };
                };
            };

            // ----- segment B: [max(start, UNARCHIVED_FIRST), upto) from buffer -----
            if (upto > UNARCHIVED_FIRST and remaining > 0) {
                let buf_start : Nat = if (start < UNARCHIVED_FIRST) { UNARCHIVED_FIRST } else { start };
                let buf_upto : Nat = upto;
                let want : Nat = buf_upto - buf_start;
                let take : Nat = if (want > remaining) { remaining } else { want };
                let base : Nat = buf_start - UNARCHIVED_FIRST;
                var i : Nat = 0;
                label bufLoop while (i < take) {
                    let tx : T.Transaction = UNARCHIVED[base + i];
                    collected.add(translate(tx));
                    i += 1;
                };
                if (remaining < take) { remaining := 0 } else { remaining -= take };
            };
        };

        {
            log_length = LAST_INDEX + 1;
            blocks = Buffer.toArray(collected);
            archived_blocks = []; // we are the terminal hop for these indices
        };
    };

    // ---------- translate motoko Transaction → ICRC-3 Block ----------

    /// ICRC-3 canonical Account is an Array of byte blobs: `[owner]` or
    /// `[owner, subaccount]`. This matches the rust ledger's `CompactAccount =
    /// #[serde(transparent)] Vec<ByteBuf>` (rs/ledger_suite/icrc1/src/
    /// compact_account.rs) and the schema validator at
    /// packages/icrc-ledger-types/src/icrc/generic_value_predicate.rs:is_account,
    /// which requires `is_array()` and rejects Maps. Every downstream
    /// indexer / Rosetta gateway / explorer decodes through that predicate,
    /// so a Map-shaped Account would break decode for every bridged block.
    func accountToValue(a : T.Account) : T.ICRC3Value {
        let owner : T.ICRC3Value = #Blob(Principal.toBlob(a.owner));
        switch (a.subaccount) {
            case (?b) { #Array([owner, #Blob(b)]) };
            case null { #Array([owner]) };  // 1-element array, NOT [owner, []]
        };
    };

    /// Build the inner `tx` map for a Mint. Optional fields (memo, ts) are
    /// OMITTED from the resulting Map when absent — matching the rust
    /// ledger's `#[serde(skip_serializing_if = "Option::is_none")]` on every
    /// optional ICRC-3 tx field (lib.rs:67-124). Validators expect either
    /// the typed value (Blob/Nat) or no key at all; a sentinel `#Map([])`
    /// would fail `is_blob()` / `is_amount()` predicates.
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

    /// Translate a motoko Transaction to an ICRC-3 BlockWithId. Unknown
    /// `kind` values (not MINT/BURN/TRANSFER) used to trap and brick every
    /// walk that touched them — replaced by a graceful "unknown" op block
    /// that carries the raw kind string for offline debugging, so one
    /// malformed legacy row can't break the entire bridge.
    func translate(tx : T.Transaction) : T.BlockWithId {
        let btype : Text = if (tx.kind == "MINT") { "1mint" }
                           else if (tx.kind == "BURN") { "1burn" }
                           else if (tx.kind == "TRANSFER") { "1xfer" }
                           else { "unknown" };

        let inner : T.ICRC3Value = switch (tx.mint, tx.burn, tx.transfer) {
            case (?m, _, _) { mintTx(m) };
            case (_, ?b, _) { burnTx(b) };
            case (_, _, ?t) { transferTx(t) };
            case _ {
                // No payload at all — emit a minimal "unknown" op that
                // preserves the raw kind text. Doesn't trap; doesn't lose
                // the index in the chain.
                #Map([
                    ("op", #Text("unknown")),
                    ("kind_raw", #Text(tx.kind)),
                ]);
            };
        };

        let blockBuf = Buffer.Buffer<(Text, T.ICRC3Value)>(3);
        // phash deliberately omitted — the legacy motoko archive has no
        // ICRC-3 hash chain to bridge into; the new rust ledger's
        // hash-chain starts at the first post-migration block. Documented
        // in MIGRATION_RUNBOOK.md "Block-index continuity". ICRC-3 spec
        // says phash MAY be absent.
        blockBuf.add(("btype", #Text(btype)));
        blockBuf.add(("ts", #Nat(Nat64.toNat(tx.timestamp))));
        blockBuf.add(("tx", inner));
        { id = tx.index; block = #Map(Buffer.toArray(blockBuf)) };
    };
};
