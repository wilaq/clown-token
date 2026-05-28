/// Types shared with the orchestrator + bridge. Byte-compatible with
/// `src/ICRC1/Types.mo` (the motoko ledger's wire shape).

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
    public type ArchivedTransaction = {
        start : Nat;
        length : Nat;
        callback : shared query (GetTransactionsRequest) -> async TransactionRange;
    };
    public type TransactionRange = { transactions : [Transaction] };
    public type GetTransactionsResponse = {
        log_length : Nat;
        first_index : Nat;
        transactions : [Transaction];
        archived_transactions : [ArchivedTransaction];
    };
    public type MetadataValue = {
        #Nat : Nat;
        #Int : Int;
        #Text : Text;
        #Blob : Blob;
    };
    public type ListBalancesPage = {
        entries : [(Account, Nat)];
        total : Nat;
        next_offset : ?Nat;
    };
    public type Result = { #ok; #err : Text };
}
