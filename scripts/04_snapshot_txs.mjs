#!/usr/bin/env node
// Snapshot every reachable transaction from the local CLOWN ledger.
//
// Output:
//   out/snapshot.ndjson — one tx per line, sorted by index, marked source=archive|ledger_buffer
//   out/archive_chain.json — list of archive canisters and their tx ranges
//   out/04_summary.json — total_tx, archive_stored_txs, archive count, etc.

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { idlFactory } from "./lib/idl_clown.mjs";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { openNdjson, log } from "./lib/io.mjs";
import { writeFileSync } from "node:fs";

const PAGE = parseInt(process.env.PAGE || "1000", 10);
const ZERO_PRINCIPAL = "aaaaa-aa";

async function main() {
  const identity = loadDfxIdentity("minter");
  const canisterId = dfxCanisterId("icrc1", "local");
  const agent = await localAgent(identity);
  const ledger = Actor.createActor(idlFactory, { agent, canisterId });

  const totalTx = Number(await ledger.get_total_tx());
  const archiveStored = Number(await ledger.get_archive_stored_txs());
  log(`total_tx=${totalTx} archive_stored_txs=${archiveStored}`);

  const snap = openNdjson("out/snapshot.ndjson");

  // 1) Walk the archive chain (if any) starting from the head returned by get_archive.
  const archives = [];
  let archiveInfo;
  try {
    archiveInfo = await ledger.get_archive();
  } catch (e) {
    archiveInfo = { canister_id: Principal.fromText(ZERO_PRINCIPAL) };
  }
  const head = archiveInfo.canister_id.toText();

  if (head !== ZERO_PRINCIPAL) {
    // Walk back to the first archive, then forward.
    let current = head;
    while (current !== ZERO_PRINCIPAL) {
      const arch = await openArchive(agent, current);
      try {
        const prev = (await arch.get_prev_archive()).toText();
        if (prev === ZERO_PRINCIPAL) break;
        current = prev;
      } catch {
        break;
      }
    }
    // Forward walk + drain.
    while (current !== ZERO_PRINCIPAL) {
      const arch = await openArchive(agent, current);
      const first = Number(await arch.get_first_tx());
      const last = Number(await arch.get_last_tx());
      const total = Number(await arch.total_transactions());
      log(`archive ${current}: [${first}, ${last}] total=${total}`);
      archives.push({ canister_id: current, first_tx: first, last_tx: last, total });
      let start = first;
      while (start <= last) {
        const length = Math.min(PAGE, last - start + 1);
        const range = await arch.get_transactions({ start: BigInt(start), length: BigInt(length) });
        for (const tx of range.transactions) {
          snap.write({ source: "archive", archive: current, ...normaliseTx(tx) });
        }
        if (range.transactions.length === 0) break;
        start += range.transactions.length;
      }
      let next;
      try {
        next = (await arch.get_next_archive()).toText();
      } catch {
        next = ZERO_PRINCIPAL;
      }
      current = next;
    }
  }

  // 2) Read indices not covered by archives via the ledger's own get_transactions.
  //    Drift case (archive_count == 0): we read everything from the ledger buffer.
  //    Normal case: we read indices >= archiveStored (the un-flushed tail).
  const ledgerStart = archives.length === 0 ? 0 : archiveStored;
  const ledgerSource = archives.length === 0 ? "ledger_buffer_stranded" : "ledger_buffer";
  if (totalTx > ledgerStart) {
    let cursor = ledgerStart;
    let count = 0;
    while (cursor < totalTx) {
      const length = Math.min(PAGE, totalTx - cursor);
      const resp = await ledger.get_transactions({ start: BigInt(cursor), length: BigInt(length) });
      for (const tx of resp.transactions) {
        snap.write({ source: ledgerSource, archive: null, ...normaliseTx(tx) });
        count++;
      }
      if (resp.transactions.length === 0) break;
      cursor += resp.transactions.length;
    }
    if (archives.length === 0) {
      log(`drift case: ${count} stranded txs in local buffer (no archive spawned)`);
    } else {
      log(`tail: ${count} unarchived txs in local buffer`);
    }
  }

  await snap.close();

  writeFileSync(
    "out/archive_chain.json",
    JSON.stringify({ head, archives }, null, 2),
  );
  writeFileSync(
    "out/04_summary.json",
    JSON.stringify({
      total_tx: totalTx,
      archive_stored_txs: archiveStored,
      archive_count: archives.length,
      head_archive: head,
    }, null, 2),
  );
  log(`-> out/snapshot.ndjson`);
  log(`-> out/archive_chain.json`);
  log(`-> out/04_summary.json`);
}

async function openArchive(agent, canisterIdText) {
  const archiveIdl = ({ IDL }) => {
    const TxIndex = IDL.Nat;
    const Subaccount = IDL.Vec(IDL.Nat8);
    const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Subaccount) });
    const Memo = IDL.Vec(IDL.Nat8);
    const Balance = IDL.Nat;
    const Timestamp = IDL.Nat64;
    const Mint = IDL.Record({ to: Account, amount: Balance, memo: IDL.Opt(Memo), created_at_time: IDL.Opt(Timestamp) });
    const Burn = IDL.Record({ from: Account, amount: Balance, memo: IDL.Opt(Memo), created_at_time: IDL.Opt(Timestamp) });
    const Transfer = IDL.Record({ from: Account, to: Account, amount: Balance, fee: IDL.Opt(Balance), memo: IDL.Opt(Memo), created_at_time: IDL.Opt(Timestamp) });
    const Transaction = IDL.Record({
      kind: IDL.Text,
      mint: IDL.Opt(Mint),
      burn: IDL.Opt(Burn),
      transfer: IDL.Opt(Transfer),
      index: TxIndex,
      timestamp: Timestamp,
    });
    const GetTransactionsRequest = IDL.Record({ start: TxIndex, length: IDL.Nat });
    const TransactionRange = IDL.Record({ transactions: IDL.Vec(Transaction) });
    return IDL.Service({
      get_first_tx: IDL.Func([], [TxIndex], ["query"]),
      get_last_tx: IDL.Func([], [TxIndex], ["query"]),
      get_prev_archive: IDL.Func([], [IDL.Principal], ["query"]),
      get_next_archive: IDL.Func([], [IDL.Principal], ["query"]),
      total_transactions: IDL.Func([], [IDL.Nat], ["query"]),
      get_transactions: IDL.Func([GetTransactionsRequest], [TransactionRange], ["query"]),
    });
  };
  return Actor.createActor(archiveIdl, { agent, canisterId: Principal.fromText(canisterIdText) });
}

function normaliseTx(tx) {
  const op = tx.kind;
  let from = null, to = null, amount = null, fee = null;
  if (tx.mint.length > 0) {
    const m = tx.mint[0];
    to = m.to.owner.toText();
    amount = m.amount.toString();
  } else if (tx.burn.length > 0) {
    const b = tx.burn[0];
    from = b.from.owner.toText();
    amount = b.amount.toString();
  } else if (tx.transfer.length > 0) {
    const t = tx.transfer[0];
    from = t.from.owner.toText();
    to = t.to.owner.toText();
    amount = t.amount.toString();
    fee = t.fee.length > 0 ? t.fee[0].toString() : null;
  }
  return {
    index: tx.index.toString(),
    kind: op,
    from,
    to,
    amount,
    fee,
    timestamp: tx.timestamp.toString(),
  };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
