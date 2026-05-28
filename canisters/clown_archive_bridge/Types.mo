/// Shared types for clown_archive_bridge. Pulled into a separate module so
/// the actor class header can reference `Transaction` in its init args.
///
/// `Account` / `Mint` / `Burn` / `Transfer` / `Transaction` mirror the motoko
/// CLOWN ledger's `get_transactions` reply shape (see legacy `Types.mo` in
/// `src/ICRC1/`). Keep them BYTE-COMPATIBLE with that wire shape — the bridge
/// composite-queries the legacy archive and decodes the reply into these.
///
/// `ICRC3Value` / `GetBlocksArg` / `BlockWithId` / `GetBlocksResult` are the
/// ICRC-3 wire types the rust ledger expects when it forwards
/// `icrc3_get_blocks` to us via the archive callback registry.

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
    /// always empty in our responses.
    public type GetBlocksResult = {
        log_length : Nat;
        blocks : [BlockWithId];
        archived_blocks : [{ args : [GetBlocksArg]; callback : shared composite query ([GetBlocksArg]) -> async GetBlocksResult }];
    };
}
