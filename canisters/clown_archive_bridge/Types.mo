/// Shared types for clown_archive_bridge. Pulled into a separate module so
/// the actor class header can reference `Transaction` in its init args.
///
/// `Account` / `Mint` / `Burn` / `Transfer` / `Transaction` mirror the motoko
/// CLOWN ledger's `get_transactions` reply shape (see legacy `Types.mo` in
/// `src/ICRC1/`). Keep them BYTE-COMPATIBLE with that wire shape — the bridge
/// pulls from the legacy archive and decodes the reply into these.
///
/// `ICRC3Value` / `GetBlocksArg` / `BlockWithId` / `GetBlocksResult` are the
/// ICRC-3 wire types the rust ledger expects when it forwards
/// `icrc3_get_blocks` to us via the archive callback registry.
///
/// `RustTransaction` / `RustMint` / `RustBurn` / `RustTransfer` and
/// `BlockRange` mirror the rust ledger's archive-callback types
/// (vendor/ledger.did: QueryArchiveFn → TransactionRange,
/// QueryBlockArchiveFn → BlockRange) so the bridge can serve the ledger's
/// `get_transactions` / `get_blocks` redirects too, not just ICRC-3.

import Principal "mo:base/Principal";
import Blob "mo:base/Blob";

module {
    public type Account = { owner : Principal; subaccount : ?Blob };

    public type Mint = {
        to : Account;
        amount : Nat;
        memo : ?Blob;
        created_at_time : ?Nat64;
    };

    public type Burn = {
        from : Account;
        amount : Nat;
        memo : ?Blob;
        created_at_time : ?Nat64;
    };

    public type Transfer = {
        from : Account;
        to : Account;
        amount : Nat;
        fee : ?Nat;
        memo : ?Blob;
        created_at_time : ?Nat64;
    };

    public type Transaction = {
        kind : Text;
        mint : ?Mint;
        burn : ?Burn;
        transfer : ?Transfer;
        index : Nat;
        timestamp : Nat64;
    };

    public type GetTransactionsRequest = { start : Nat; length : Nat };
    public type TransactionRange = { transactions : [Transaction] };

    public type ICRC3Value = {
        #Blob : Blob;
        #Text : Text;
        #Nat : Nat;
        #Int : Int;
        #Array : [ICRC3Value];
        #Map : [(Text, ICRC3Value)];
    };

    public type GetBlocksArg = { start : Nat; length : Nat };
    public type BlockWithId = { id : Nat; block : ICRC3Value };

    /// The rust ledger's callback type is
    /// `func (vec GetBlocksArg) -> (GetBlocksResult) query`. The bridge
    /// returns no further `archived_blocks` (the rust ledger expects to
    /// terminate the redirect chain at this canister), so that vec is
    /// always empty in our responses. Since the bridge serves from its own
    /// stable store, `icrc3_get_blocks` is a PLAIN query — matching the
    /// ledger's declared callback mode, and callable from replicated
    /// (on-chain) contexts like an index canister.
    public type GetBlocksResult = {
        log_length : Nat;
        blocks : [BlockWithId];
        archived_blocks : [{ args : [GetBlocksArg]; callback : shared query ([GetBlocksArg]) -> async GetBlocksResult }];
    };

    // ---------- rust-ledger archive callback shapes (vendor/ledger.did) ----------

    /// vendor/ledger.did `Transaction` — the ICRC-1 `get_transactions`
    /// redirect shape. Field set is a superset of the motoko one (approve,
    /// fee_collector, spender, mint/burn fee); the bridge fills the extras
    /// with null.
    public type RustMint = {
        to : Account;
        memo : ?Blob;
        created_at_time : ?Nat64;
        amount : Nat;
        fee : ?Nat;
    };

    public type RustBurn = {
        from : Account;
        memo : ?Blob;
        created_at_time : ?Nat64;
        amount : Nat;
        spender : ?Account;
        fee : ?Nat;
    };

    public type RustTransfer = {
        to : Account;
        fee : ?Nat;
        from : Account;
        memo : ?Blob;
        created_at_time : ?Nat64;
        amount : Nat;
        spender : ?Account;
    };

    public type RustFeeCollector = {
        caller : ?Principal;
        fee_collector : ?Account;
        ts : ?Nat64;
        mthd : ?Text;
    };

    /// vendor/ledger.did `Approve` — never populated by the legacy ledger
    /// (no ICRC-2 surface existed), but mirrored exactly so our reply type
    /// matches the ledger's declared callback type.
    public type RustApprove = {
        fee : ?Nat;
        from : Account;
        memo : ?Blob;
        created_at_time : ?Nat64;
        amount : Nat;
        expected_allowance : ?Nat;
        expires_at : ?Nat64;
        spender : Account;
    };

    public type RustTransaction = {
        burn : ?RustBurn;
        kind : Text;
        mint : ?RustMint;
        approve : ?RustApprove;
        fee_collector : ?RustFeeCollector;
        timestamp : Nat64;
        transfer : ?RustTransfer;
    };

    /// `QueryArchiveFn` reply: record { transactions : vec Transaction }.
    public type RustTransactionRange = { transactions : [RustTransaction] };

    /// `QueryBlockArchiveFn` reply: record { blocks : vec Value }. `Value`
    /// is the same generic tree as ICRC3Value (the rust variant also has a
    /// Nat64 tag we never emit — candid variant subtyping makes that fine).
    public type BlockRange = { blocks : [ICRC3Value] };

    /// pull_chunk progress report.
    public type PullProgress = {
        pulled : Nat;
        total : Nat;
        complete : Bool;
    };
}
