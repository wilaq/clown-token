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
import Blob "mo:base/Blob";
import Array "mo:base/Array";
import Debug "mo:base/Debug";
import Text "mo:base/Text";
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
        var collected : [T.BlockWithId] = [];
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
                    for (tx in resp.transactions.vals()) {
                        collected := Array.append(collected, [translate(tx)]);
                    };
                    if (remaining < take) { remaining := 0 } else { remaining -= take };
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
                    collected := Array.append(collected, [translate(tx)]);
                    i += 1;
                };
                if (remaining < take) { remaining := 0 } else { remaining -= take };
            };
        };

        {
            log_length = LAST_INDEX + 1;
            blocks = collected;
            archived_blocks = []; // we are the terminal hop for these indices
        };
    };

    // ---------- translate motoko Transaction → ICRC-3 Block ----------

    func accountToValue(a : T.Account) : T.ICRC3Value {
        let sub : T.ICRC3Value = switch (a.subaccount) {
            case (?b) { #Blob(b) };
            case null { #Array([]) }; // ICRC-1 canonical "no subaccount"
        };
        #Map([("owner", #Blob(Principal.toBlob(a.owner))), ("subaccount", sub)]);
    };

    func optBlob(o : ?Blob) : T.ICRC3Value {
        switch o { case (?b) { #Blob(b) }; case null { #Map([]) } };
    };

    func optNat(o : ?Nat) : T.ICRC3Value {
        switch o { case (?n) { #Nat(n) }; case null { #Map([]) } };
    };

    func optNat64(o : ?Nat64) : T.ICRC3Value {
        switch o { case (?n) { #Nat(Nat64.toNat(n)) }; case null { #Map([]) } };
    };

    func translate(tx : T.Transaction) : T.BlockWithId {
        let btype : Text = if (tx.kind == "MINT") { "1mint" }
                           else if (tx.kind == "BURN") { "1burn" }
                           else if (tx.kind == "TRANSFER") { "1xfer" }
                           else { Debug.trap("unexpected motoko tx kind: " # tx.kind) };

        let inner : T.ICRC3Value = switch (tx.mint, tx.burn, tx.transfer) {
            case (?m, _, _) {
                #Map([
                    ("op", #Text("mint")),
                    ("to", accountToValue(m.to)),
                    ("amt", #Nat(m.amount)),
                    ("memo", optBlob(m.memo)),
                    ("ts", optNat64(m.created_at_time)),
                ]);
            };
            case (_, ?b, _) {
                #Map([
                    ("op", #Text("burn")),
                    ("from", accountToValue(b.from)),
                    ("amt", #Nat(b.amount)),
                    ("memo", optBlob(b.memo)),
                    ("ts", optNat64(b.created_at_time)),
                ]);
            };
            case (_, _, ?t) {
                #Map([
                    ("op", #Text("xfer")),
                    ("from", accountToValue(t.from)),
                    ("to", accountToValue(t.to)),
                    ("amt", #Nat(t.amount)),
                    ("fee", optNat(t.fee)),
                    ("memo", optBlob(t.memo)),
                    ("ts", optNat64(t.created_at_time)),
                ]);
            };
            case _ { Debug.trap("transaction has no payload"); };
        };

        let block : T.ICRC3Value = #Map([
            // phash deliberately omitted — the legacy motoko archive has no
            // ICRC-3 hash chain to bridge into; the new rust ledger's
            // hash-chain starts at the first post-migration block. Documented
            // in the migration runbook. Note ICRC-3 spec: phash MAY be absent.
            ("btype", #Text(btype)),
            ("ts", #Nat(Nat64.toNat(tx.timestamp))),
            ("tx", inner),
        ]);
        { id = tx.index; block = block };
    };
};
