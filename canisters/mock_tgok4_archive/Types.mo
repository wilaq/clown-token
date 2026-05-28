/// Types shared with the orchestrator + bridge. Byte-compatible with the
/// motoko icrc1 Transaction shape (src/ICRC1/Types.mo).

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
}
