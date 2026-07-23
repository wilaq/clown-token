#!/usr/bin/env node
// Synthetic-history rehearsal step 1: generate the synthetic transaction
// history + holder set, then install both mock canisters with that data.
//
//   - mock_tgok4_archive — 2 500 synthetic txs at indices [0, 2 499]
//   - mock_source_clown  — 500 synthetic txs at indices [2 500, 2 999]
//                          (the "live buffer") + the holder set
//
// Combined, the source canister advertises:
//   get_total_tx           = 3000   (cutoff N for the rust ledger)
//   get_archive_stored_txs = 2500   (K — last legacy archive index + 1)
//   get_archive            = mock_tgok4_archive principal
//
// The holders here become the snapshot the orchestrator imports into the
// rust ledger as mints starting at index 3 000.
//
// Output: out/synthetic_rehearsal.json (summary + holder list for 11_verify).

import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { Actor } from "@dfinity/agent";
import { IDL } from "@dfinity/candid";
import { Principal } from "@dfinity/principal";
import { localAgent, loadDfxIdentity, dfxCanisterId } from "./lib/agent.mjs";
import { log } from "./lib/io.mjs";

// Knob defaults match the approved plan ("rehearsal" column in
// .claude/plans/had-this-convo-with-lucky-fog.md).
const ARCHIVED_TXS = parseInt(process.env.ARCHIVED_TXS || "4501", 10); // K (ledger's archived count, INCLUDING the lost prefix)
const BUFFERED_TXS = parseInt(process.env.BUFFERED_TXS || "500", 10);  // N-K
// Truthful-mainnet layout (measured 2026-07-23): the archive is POSITION-
// indexed and global txs [0, POSITION_OFFSET-1] exist in NO canister (lost
// to an abandoned first archive). The mock archive therefore holds only
// K - POSITION_OFFSET txs, at positions [0, K-POSITION_OFFSET), carrying
// global ids [POSITION_OFFSET, K).
const POSITION_OFFSET = parseInt(process.env.POSITION_OFFSET || "2001", 10);
if (POSITION_OFFSET >= ARCHIVED_TXS) {
  console.error(`POSITION_OFFSET (${POSITION_OFFSET}) must be < ARCHIVED_TXS (${ARCHIVED_TXS})`);
  process.exit(1);
}
const HOLDERS = parseInt(process.env.HOLDERS || "60", 10);
const SYMBOL = process.env.TOKEN_SYMBOL || "CLOWN";
const NAME = process.env.TOKEN_NAME || "Insane Clown Protocol";
const FEE = BigInt(process.env.FEE || "50000");
const DECIMALS = parseInt(process.env.DECIMALS || "8", 10);
const HOLDER_SEED_BAL = BigInt(process.env.HOLDER_SEED_BAL || "1000000000"); // 10 CLOWN

// Synthetic logo (1-byte PNG-ish marker) so 02b's "icrc1:logo" forwarding
// check has something to forward. Optional.
const LOGO_BLOB = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

const Account = IDL.Record({
  owner: IDL.Principal,
  subaccount: IDL.Opt(IDL.Vec(IDL.Nat8)),
});
const Mint = IDL.Record({
  to: Account,
  amount: IDL.Nat,
  memo: IDL.Opt(IDL.Vec(IDL.Nat8)),
  created_at_time: IDL.Opt(IDL.Nat64),
});
const Burn = IDL.Record({
  from: Account,
  amount: IDL.Nat,
  memo: IDL.Opt(IDL.Vec(IDL.Nat8)),
  created_at_time: IDL.Opt(IDL.Nat64),
});
const Transfer = IDL.Record({
  from: Account,
  to: Account,
  amount: IDL.Nat,
  fee: IDL.Opt(IDL.Nat),
  memo: IDL.Opt(IDL.Vec(IDL.Nat8)),
  created_at_time: IDL.Opt(IDL.Nat64),
});
const Transaction = IDL.Record({
  kind: IDL.Text,
  mint: IDL.Opt(Mint),
  burn: IDL.Opt(Burn),
  transfer: IDL.Opt(Transfer),
  index: IDL.Nat,
  timestamp: IDL.Nat64,
});

// Generate a deterministic but spread-out set of "holder" principals.
function syntheticHolder(i) {
  // A 29-byte principal — opaque/self-authenticating shape. Use a counter +
  // 0x00 padding to make them distinct.
  const bytes = new Uint8Array(29);
  bytes[0] = 0xff; // domain separator-ish; not authentication-derived (rehearsal only)
  bytes[1] = (i >> 24) & 0xff;
  bytes[2] = (i >> 16) & 0xff;
  bytes[3] = (i >> 8) & 0xff;
  bytes[4] = i & 0xff;
  // Pad rest with i-derived noise so principal.toText is unique
  for (let j = 5; j < 29; j++) bytes[j] = (i * 31 + j) & 0xff;
  return Principal.fromUint8Array(bytes);
}

function mkMint(idx, holderOwner) {
  return {
    kind: "MINT",
    mint: [{
      to: { owner: holderOwner, subaccount: [] },
      amount: 1_000n,
      memo: [],
      created_at_time: [BigInt(1_700_000_000_000_000_000n + BigInt(idx))],
    }],
    burn: [],
    transfer: [],
    index: BigInt(idx),
    timestamp: BigInt(1_700_000_000_000_000_000n + BigInt(idx)),
  };
}
function mkTransfer(idx, fromOwner, toOwner) {
  return {
    kind: "TRANSFER",
    mint: [],
    burn: [],
    transfer: [{
      from: { owner: fromOwner, subaccount: [] },
      to: { owner: toOwner, subaccount: [] },
      amount: 100n,
      fee: [FEE],
      memo: [],
      created_at_time: [BigInt(1_700_000_000_000_000_000n + BigInt(idx))],
    }],
    index: BigInt(idx),
    timestamp: BigInt(1_700_000_000_000_000_000n + BigInt(idx)),
  };
}

async function main() {
  log(`profile: ARCHIVED_TXS=${ARCHIVED_TXS} BUFFERED_TXS=${BUFFERED_TXS} HOLDERS=${HOLDERS}`);
  const totalTx = ARCHIVED_TXS + BUFFERED_TXS;
  log(`total chain length = ${totalTx} (cutoff N for the rust ledger)`);

  // Build the holder set — these become the mints we import after install.
  //
  // The FIRST two holders are real dfx identities (alice, default) so the
  // post-unpause transfer test in 11_verify_post_migration has a real signer
  // to push a real `icrc1_transfer` through. The rest are deterministic
  // synthetic principals just to scale up the holder count.
  const holders = [];
  try {
    const aliceP = Principal.fromText(
      execSync("dfx identity get-principal --identity alice", { encoding: "utf8" }).trim(),
    );
    holders.push({ owner: aliceP, amount: HOLDER_SEED_BAL });
  } catch {
    log(`WARN: dfx identity 'alice' not found — post-unpause transfer test may fail`);
    holders.push({ owner: syntheticHolder(0), amount: HOLDER_SEED_BAL });
  }
  try {
    const defaultP = Principal.fromText(
      execSync("dfx identity get-principal --identity default", { encoding: "utf8" }).trim(),
    );
    holders.push({ owner: defaultP, amount: HOLDER_SEED_BAL });
  } catch {
    holders.push({ owner: syntheticHolder(1), amount: HOLDER_SEED_BAL });
  }
  for (let i = holders.length; i < HOLDERS; i++) {
    holders.push({ owner: syntheticHolder(i), amount: HOLDER_SEED_BAL });
  }

  // Build the synthetic transactions. Mix of mints (≈25%) and transfers (75%)
  // so the bridge translates a variety of btypes. Use a rolling holder index.
  function syntheticTx(idx) {
    const isMint = idx % 4 === 0;
    if (isMint) {
      const h = holders[idx % HOLDERS].owner;
      return mkMint(idx, h);
    } else {
      const fromH = holders[(idx * 7) % HOLDERS].owner;
      const toH = holders[(idx * 11 + 3) % HOLDERS].owner;
      return mkTransfer(idx, fromH, toH);
    }
  }

  // ----- 1) install mock_tgok4_archive: positions [0, K-OFFSET) holding
  // global ids [OFFSET, K) — the truthful mainnet layout (hole below OFFSET).
  const archiveHeld = ARCHIVED_TXS - POSITION_OFFSET;
  log(`generating ${archiveHeld} archive txs (global ids [${POSITION_OFFSET}, ${ARCHIVED_TXS}); hole [0, ${POSITION_OFFSET}))`);
  const archiveTxs = [];
  for (let i = POSITION_OFFSET; i < ARCHIVED_TXS; i++) archiveTxs.push(syntheticTx(i));
  // Create + install
  try {
    execSync(`dfx canister create mock_tgok4_archive --no-wallet`, { stdio: "inherit" });
  } catch {}
  const archiveInitIdl = IDL.Record({ transactions: IDL.Vec(Transaction) });
  const archiveInit = IDL.encode([archiveInitIdl], [{ transactions: archiveTxs }]);
  writeFileSync("out/mock_tgok4_init.bin", Buffer.from(archiveInit));
  writeFileSync("out/mock_tgok4_init.hex", Buffer.from(archiveInit).toString("hex"));
  log(`-> out/mock_tgok4_init.bin (${archiveInit.byteLength} B)`);
  execSync(
    `dfx canister install mock_tgok4_archive --argument-file out/mock_tgok4_init.hex --argument-type raw --mode reinstall --yes --wasm .out/mock_tgok4.wasm`,
    { stdio: "inherit" },
  );
  const archiveId = dfxCanisterId("mock_tgok4_archive", "local");
  log(`mock_tgok4_archive id: ${archiveId.toText()}`);

  // ----- 2) install mock_source_clown with BUFFERED_TXS + holders ----
  log(`generating ${BUFFERED_TXS} buffer txs at indices [${ARCHIVED_TXS}, ${totalTx})`);
  const bufferTxs = [];
  for (let i = ARCHIVED_TXS; i < totalTx; i++) bufferTxs.push(syntheticTx(i));
  try {
    execSync(`dfx canister create mock_source_clown --no-wallet`, { stdio: "inherit" });
  } catch {}
  const MetadataValue = IDL.Variant({
    Nat: IDL.Nat,
    Int: IDL.Int,
    Text: IDL.Text,
    Blob: IDL.Vec(IDL.Nat8),
  });
  const sourceInitIdl = IDL.Record({
    live_buffer: IDL.Vec(Transaction),
    archived_end: IDL.Nat,
    legacy_archive: IDL.Principal,
    balances: IDL.Vec(IDL.Tuple(Account, IDL.Nat)),
    token_symbol: IDL.Text,
    token_name: IDL.Text,
    transfer_fee: IDL.Nat,
    decimals: IDL.Nat8,
    metadata: IDL.Vec(IDL.Tuple(IDL.Text, MetadataValue)),
  });
  const sourceInit = IDL.encode([sourceInitIdl], [{
    live_buffer: bufferTxs,
    archived_end: BigInt(ARCHIVED_TXS - 1),
    legacy_archive: archiveId,
    balances: holders.map((h) => [{ owner: h.owner, subaccount: [] }, h.amount]),
    token_symbol: SYMBOL,
    token_name: NAME,
    transfer_fee: FEE,
    decimals: DECIMALS,
    metadata: [["icrc1:logo", { Blob: LOGO_BLOB }]],
  }]);
  writeFileSync("out/mock_source_init.bin", Buffer.from(sourceInit));
  writeFileSync("out/mock_source_init.hex", Buffer.from(sourceInit).toString("hex"));
  log(`-> out/mock_source_init.bin (${sourceInit.byteLength} B)`);
  execSync(
    `dfx canister install mock_source_clown --argument-file out/mock_source_init.hex --argument-type raw --mode reinstall --yes --wasm .out/mock_source.wasm`,
    { stdio: "inherit" },
  );
  const sourceId = dfxCanisterId("mock_source_clown", "local");
  log(`mock_source_clown id: ${sourceId.toText()}`);

  // ----- 3) sanity-query both
  const minter = loadDfxIdentity("default");
  const agent = await localAgent(minter);
  const archiveIdl = ({ IDL }) => IDL.Service({
    total_transactions: IDL.Func([], [IDL.Nat], ["query"]),
  });
  const sourceIdl = ({ IDL }) => IDL.Service({
    get_total_tx: IDL.Func([], [IDL.Nat], ["query"]),
    get_archive_stored_txs: IDL.Func([], [IDL.Nat], ["query"]),
    get_archive: IDL.Func([], [IDL.Service({})], ["query"]),
    icrc1_total_supply: IDL.Func([], [IDL.Nat], ["query"]),
    count_balances: IDL.Func([], [IDL.Nat], ["query"]),
  });
  const archiveActor = Actor.createActor(archiveIdl, { agent, canisterId: archiveId });
  const sourceActor = Actor.createActor(sourceIdl, { agent, canisterId: sourceId });

  const aTotal = await archiveActor.total_transactions();
  const sTotal = await sourceActor.get_total_tx();
  const sStored = await sourceActor.get_archive_stored_txs();
  const sArch = await sourceActor.get_archive();
  const sSupply = await sourceActor.icrc1_total_supply();
  const sHolders = await sourceActor.count_balances();
  log(`archive.total_transactions = ${aTotal}`);
  log(`source.get_total_tx = ${sTotal}`);
  log(`source.get_archive_stored_txs = ${sStored}`);
  log(`source.get_archive = ${sArch.toText()}`);
  log(`source.icrc1_total_supply = ${sSupply}`);
  log(`source.count_balances = ${sHolders}`);
  if (aTotal !== BigInt(ARCHIVED_TXS - POSITION_OFFSET)) throw new Error(`archive count mismatch: ${aTotal} vs ${ARCHIVED_TXS - POSITION_OFFSET}`);
  if (sTotal !== BigInt(totalTx)) throw new Error(`source total_tx mismatch: ${sTotal} vs ${totalTx}`);
  if (sStored !== BigInt(ARCHIVED_TXS)) throw new Error(`source archive_stored_txs mismatch: ${sStored} vs ${ARCHIVED_TXS}`);
  if (sArch.toText() !== archiveId.toText()) throw new Error(`source.get_archive mismatch`);
  if (sHolders !== BigInt(HOLDERS)) throw new Error(`holders mismatch: ${sHolders} vs ${HOLDERS}`);

  writeFileSync(
    "out/synthetic_rehearsal.json",
    JSON.stringify({
      archived_txs: ARCHIVED_TXS,
      position_offset: POSITION_OFFSET,
      archive_held_txs: ARCHIVED_TXS - POSITION_OFFSET,
      buffered_txs: BUFFERED_TXS,
      total_tx: totalTx,
      holders: HOLDERS,
      mock_tgok4_archive_id: archiveId.toText(),
      mock_source_clown_id: sourceId.toText(),
      symbol: SYMBOL,
      name: NAME,
      fee: FEE.toString(),
      decimals: DECIMALS,
      total_supply: sSupply.toString(),
      // Holder principal list (text-form), in the same order they were
      // installed into mock_source_clown.balances. 15b reads this to emit
      // out/pre_upgrade_state.json for 11_verify_post_migration.
      holder_principals: holders.map((h) => h.owner.toText()),
      holder_seed_balance: HOLDER_SEED_BAL.toString(),
    }, null, 2),
  );
  log(`-> out/synthetic_rehearsal.json`);
}

main().catch((e) => { console.error(e?.stack || e); process.exit(1); });
