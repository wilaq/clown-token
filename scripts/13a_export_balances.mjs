#!/usr/bin/env node
// Audit-side balance export. Runs as one of the principals authorized in
// `migration_exporters` (proposal #1's upgrade arg) and paginates the new
// migration-endpoints `list_balances` to dump every non-zero (account,
// balance). Writes out/audit_export_<identity>.json with the sorted entries
// + sum + sha256 — scripts/13b cross-checks two or more of these.
//
// This is the rehearsal stand-in for "step 3" of the mainnet runbook: a couple
// of audit principals independently export, compare hashes, and confirm the
// mechanism works BEFORE the DAO hands control to the orchestrator. It does
// NOT participate in the actual migration snapshot (that's still the
// orchestrator's authoritative post-set_readonly snapshot in step D).
//
// Env:
//   AUDIT_IDENTITY  dfx identity name (e.g. alice, bob)  [required]
//   PAGE_SIZE       requested page size; server clamps to 5_000
//                                                          [default 5000]

import { Actor } from "@dfinity/agent";
import { Principal } from "@dfinity/principal";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log } from "./lib/io.mjs";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const idlFactory = ({ IDL }) => {
  const Sub = IDL.Vec(IDL.Nat8);
  const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Sub) });
  const ListBalancesPage = IDL.Record({
    entries: IDL.Vec(IDL.Tuple(Account, IDL.Nat)),
    total: IDL.Nat,
    next_offset: IDL.Opt(IDL.Nat),
  });
  return IDL.Service({
    list_balances: IDL.Func([IDL.Nat, IDL.Nat], [ListBalancesPage], ["query"]),
    count_balances: IDL.Func([], [IDL.Nat], ["query"]),
    icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
  });
};

const IDENTITY = process.env.AUDIT_IDENTITY;
if (!IDENTITY) { console.error("AUDIT_IDENTITY required (dfx identity name)"); process.exit(1); }
const PAGE_SIZE = BigInt(process.env.PAGE_SIZE || "5000");

function accountKey(acc) {
  // Canonical key for sort: principal text + ":" + subaccount hex (or "_").
  const sub = acc.subaccount.length === 0
    ? "_"
    : Buffer.from(acc.subaccount[0]).toString("hex");
  return `${acc.owner.toText()}:${sub}`;
}

async function main() {
  const identity = loadDfxIdentity(IDENTITY);
  const principal = identity.getPrincipal();
  const canisterId = dfxCanisterId("icrc1", "local");
  const ledger = Actor.createActor(idlFactory, { agent: await localAgent(identity), canisterId });

  log(`audit export: identity=${IDENTITY} principal=${principal.toText()} page_size=${PAGE_SIZE}`);
  const declared = await ledger.count_balances();
  const supply = await ledger.icrc1_total_supply();
  log(`count_balances=${declared}  icrc1_total_supply=${supply}`);

  const rows = [];
  let offset = 0n;
  let pages = 0;
  while (true) {
    const page = await ledger.list_balances(offset, PAGE_SIZE);
    rows.push(...page.entries);
    pages++;
    if (page.next_offset.length === 0) break;        // exhausted
    offset = page.next_offset[0];
    if (pages % 5 === 0) log(`  page ${pages}: cumulative=${rows.length}/${page.total}`);
  }
  log(`pulled ${rows.length} rows in ${pages} pages`);

  if (rows.length === 0 && declared > 0n) {
    log(`FAIL: export returned 0 rows but count_balances=${declared} — auth gate likely denied (caller not in migration_exporters?)`);
    process.exit(2);
  }

  // Canonical sort so two exporters' files are byte-comparable.
  const sorted = rows
    .map(([acc, bal]) => [accountKey(acc), acc, bal])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, acc, bal]) => ({
      owner: acc.owner.toText(),
      subaccount: acc.subaccount.length === 0 ? null : Buffer.from(acc.subaccount[0]).toString("hex"),
      balance: bal.toString(),
    }));

  const sum = sorted.reduce((acc, r) => acc + BigInt(r.balance), 0n);
  const hash = createHash("sha256")
    .update(JSON.stringify(sorted))
    .digest("hex");

  const out = {
    audit_identity: IDENTITY,
    audit_principal: principal.toText(),
    canister_id: canisterId.toText(),
    page_size_requested: PAGE_SIZE.toString(),
    pages,
    rows: sorted.length,
    sum: sum.toString(),
    declared_count_balances: declared.toString(),
    declared_total_supply: supply.toString(),
    sha256_sorted_entries: hash,
    entries: sorted,
  };
  const path = `out/audit_export_${IDENTITY}.json`;
  writeFileSync(path, JSON.stringify(out, null, 2));
  log(`-> ${path}`);
  console.log(`[audit-${IDENTITY}] rows=${sorted.length} sum=${sum} count_balances=${declared} supply=${supply} sha=${hash.slice(0, 16)}`);
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
