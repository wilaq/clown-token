// IDL for the CLOWN Motoko ICRC-1 ledger.
// Mirrors src/ICRC1/Canisters/Token.mo and the NatLabs Transaction/Account/TransferArg types.
// Only the methods this test suite uses are included.

export const idlFactory = ({ IDL }) => {
  const Subaccount = IDL.Vec(IDL.Nat8);
  const Account = IDL.Record({
    owner: IDL.Principal,
    subaccount: IDL.Opt(Subaccount),
  });
  const Balance = IDL.Nat;
  const Timestamp = IDL.Nat64;
  const Memo = IDL.Vec(IDL.Nat8);
  const TxIndex = IDL.Nat;

  const TransferArgs = IDL.Record({
    from_subaccount: IDL.Opt(Subaccount),
    to: Account,
    amount: Balance,
    fee: IDL.Opt(Balance),
    memo: IDL.Opt(Memo),
    created_at_time: IDL.Opt(Timestamp),
  });

  const TransferError = IDL.Variant({
    BadFee: IDL.Record({ expected_fee: Balance }),
    BadBurn: IDL.Record({ min_burn_amount: Balance }),
    InsufficientFunds: IDL.Record({ balance: Balance }),
    TooOld: IDL.Null,
    CreatedInFuture: IDL.Record({ ledger_time: Timestamp }),
    Duplicate: IDL.Record({ duplicate_of: TxIndex }),
    TemporarilyUnavailable: IDL.Null,
    GenericError: IDL.Record({ error_code: IDL.Nat, message: IDL.Text }),
  });

  const TransferResult = IDL.Variant({ Ok: TxIndex, Err: TransferError });

  const Mint = IDL.Record({
    to: Account,
    amount: Balance,
    memo: IDL.Opt(Memo),
    created_at_time: IDL.Opt(Timestamp),
  });

  const Burn = IDL.Record({
    from: Account,
    amount: Balance,
    memo: IDL.Opt(Memo),
    created_at_time: IDL.Opt(Timestamp),
  });

  const Transfer = IDL.Record({
    from: Account,
    to: Account,
    amount: Balance,
    fee: IDL.Opt(Balance),
    memo: IDL.Opt(Memo),
    created_at_time: IDL.Opt(Timestamp),
  });

  const Transaction = IDL.Record({
    kind: IDL.Text,
    mint: IDL.Opt(Mint),
    burn: IDL.Opt(Burn),
    transfer: IDL.Opt(Transfer),
    index: TxIndex,
    timestamp: Timestamp,
  });

  const GetTransactionsRequest = IDL.Record({
    start: TxIndex,
    length: IDL.Nat,
  });

  const TransactionRange = IDL.Record({
    transactions: IDL.Vec(Transaction),
  });

  const QueryArchiveFn = IDL.Func([GetTransactionsRequest], [TransactionRange], ["query"]);

  const ArchivedTransaction = IDL.Record({
    start: TxIndex,
    length: IDL.Nat,
    callback: QueryArchiveFn,
  });

  const GetTransactionsResponse = IDL.Record({
    log_length: IDL.Nat,
    first_index: TxIndex,
    transactions: IDL.Vec(Transaction),
    archived_transactions: IDL.Vec(ArchivedTransaction),
  });

  const ArchiveInterface = IDL.Service({
    get_first_tx: IDL.Func([], [TxIndex], ["query"]),
    get_last_tx: IDL.Func([], [TxIndex], ["query"]),
    get_prev_archive: IDL.Func([], [IDL.Principal], ["query"]),
    get_next_archive: IDL.Func([], [IDL.Principal], ["query"]),
    total_transactions: IDL.Func([], [IDL.Nat], ["query"]),
    get_transactions: IDL.Func([GetTransactionsRequest], [TransactionRange], ["query"]),
    remaining_capacity: IDL.Func([], [IDL.Nat], ["query"]),
    max_memory: IDL.Func([], [IDL.Nat], ["query"]),
    total_used: IDL.Func([], [IDL.Nat], ["query"]),
  });

  const Value = IDL.Variant({
    Nat: IDL.Nat,
    Int: IDL.Int,
    Text: IDL.Text,
    Blob: IDL.Vec(IDL.Nat8),
  });

  return IDL.Service({
    icrc1_name: IDL.Func([], [IDL.Text], ["query"]),
    icrc1_symbol: IDL.Func([], [IDL.Text], ["query"]),
    icrc1_decimals: IDL.Func([], [IDL.Nat8], ["query"]),
    icrc1_fee: IDL.Func([], [Balance], ["query"]),
    icrc1_metadata: IDL.Func([], [IDL.Vec(IDL.Tuple(IDL.Text, Value))], ["query"]),
    icrc1_total_supply: IDL.Func([], [Balance], ["query"]),
    icrc1_minting_account: IDL.Func([], [IDL.Opt(Account)], ["query"]),
    icrc1_balance_of: IDL.Func([Account], [Balance], ["query"]),
    icrc1_transfer: IDL.Func([TransferArgs], [TransferResult], []),
    mint: IDL.Func([Mint], [TransferResult], []),
    get_total_tx: IDL.Func([], [IDL.Nat], ["query"]),
    get_archive_stored_txs: IDL.Func([], [IDL.Nat], ["query"]),
    get_transactions: IDL.Func([GetTransactionsRequest], [GetTransactionsResponse], ["query"]),
    get_transaction: IDL.Func([TxIndex], [IDL.Opt(Transaction)], []),
    get_archive: IDL.Func([], [IDL.Record({ canister_id: IDL.Principal })], ["query"]),
  });
};
