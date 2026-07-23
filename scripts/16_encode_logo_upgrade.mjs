#!/usr/bin/env node
// Encode LedgerArg::Upgrade(opt UpgradeArgs{ metadata = [("icrc1:logo", Text <dataurl>)] })
// for the rust icrc1 ledger — the safe, designed knob for changing the logo.
// ONLY the metadata field is set; every other UpgradeArgs field is None
// (unchanged). Mode is `upgrade`: no reinstall, no state reset.
//
// Env:  LOGO_DATAURL_FILE  path to a file containing the data: URL   [required]
//       OUT                output hex path (default out/logo_upgrade_args.hex)
// Also writes an INIT args hex for the LOCAL dry-run when INIT_OUT is set.

import { IDL } from "@dfinity/candid";
import { Principal } from "@dfinity/principal";
import { readFileSync, writeFileSync } from "node:fs";

const dataUrl = readFileSync(process.env.LOGO_DATAURL_FILE, "utf8").trim();
if (!dataUrl.startsWith("data:image/")) throw new Error("not a data:image/ URL");

const MetadataValue = IDL.Variant({ Nat: IDL.Nat, Int: IDL.Int, Text: IDL.Text, Blob: IDL.Vec(IDL.Nat8) });
const ChangeFeeCollector = IDL.Variant({ Unset: IDL.Null, SetTo: IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(IDL.Vec(IDL.Nat8)) }) });
const ChangeArchiveOptions = IDL.Record({
  num_blocks_to_archive: IDL.Opt(IDL.Nat64),
  max_transactions_per_response: IDL.Opt(IDL.Nat64),
  trigger_threshold: IDL.Opt(IDL.Nat64),
  more_controller_ids: IDL.Opt(IDL.Vec(IDL.Principal)),
  max_message_size_bytes: IDL.Opt(IDL.Nat64),
  cycles_for_archive_creation: IDL.Opt(IDL.Nat64),
  node_max_memory_size_bytes: IDL.Opt(IDL.Nat64),
  controller_id: IDL.Opt(IDL.Principal),
});
const UpgradeArgs = IDL.Record({
  metadata: IDL.Opt(IDL.Vec(IDL.Tuple(IDL.Text, MetadataValue))),
  token_symbol: IDL.Opt(IDL.Text),
  token_name: IDL.Opt(IDL.Text),
  transfer_fee: IDL.Opt(IDL.Nat),
  change_fee_collector: IDL.Opt(ChangeFeeCollector),
  max_memo_length: IDL.Opt(IDL.Nat16),
  feature_flags: IDL.Opt(IDL.Record({ icrc2: IDL.Bool })),
  change_archive_options: IDL.Opt(ChangeArchiveOptions),
  index_principal: IDL.Opt(IDL.Principal),
});

// The patched ledger's LedgerArg adds init-only fields; Upgrade variant is stock.
const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(IDL.Vec(IDL.Nat8)) });
const ArchiveOptions = IDL.Record({
  num_blocks_to_archive: IDL.Nat64,
  max_transactions_per_response: IDL.Opt(IDL.Nat64),
  trigger_threshold: IDL.Nat64,
  more_controller_ids: IDL.Opt(IDL.Vec(IDL.Principal)),
  max_message_size_bytes: IDL.Opt(IDL.Nat64),
  cycles_for_archive_creation: IDL.Opt(IDL.Nat64),
  node_max_memory_size_bytes: IDL.Opt(IDL.Nat64),
  controller_id: IDL.Principal,
});
const ExternalArchiveEntry = IDL.Record({ canister_id: IDL.Principal, start: IDL.Nat64, end: IDL.Nat64 });
const InitArgs = IDL.Record({
  minting_account: Account,
  fee_collector_account: IDL.Opt(Account),
  transfer_fee: IDL.Nat,
  decimals: IDL.Opt(IDL.Nat8),
  max_memo_length: IDL.Opt(IDL.Nat16),
  token_symbol: IDL.Text,
  token_name: IDL.Text,
  metadata: IDL.Vec(IDL.Tuple(IDL.Text, MetadataValue)),
  initial_balances: IDL.Vec(IDL.Tuple(Account, IDL.Nat)),
  feature_flags: IDL.Opt(IDL.Record({ icrc2: IDL.Bool })),
  archive_options: ArchiveOptions,
  index_principal: IDL.Opt(IDL.Principal),
  paused: IDL.Opt(IDL.Bool),
  migration_loader: IDL.Opt(IDL.Principal),
  expected_total_supply: IDL.Opt(IDL.Nat),
  external_archives: IDL.Opt(IDL.Vec(ExternalArchiveEntry)),
});
const LedgerArg = IDL.Variant({ Init: InitArgs, Upgrade: IDL.Opt(UpgradeArgs) });

const upgrade = {
  Upgrade: [{
    metadata: [[["icrc1:logo", { Text: dataUrl }]]],
    token_symbol: [], token_name: [], transfer_fee: [], change_fee_collector: [],
    max_memo_length: [], feature_flags: [], change_archive_options: [], index_principal: [],
  }],
};
const out = process.env.OUT || "out/logo_upgrade_args.hex";
const encoded = IDL.encode([LedgerArg], [upgrade]);
writeFileSync(out, Buffer.from(encoded).toString("hex"));
console.error(`-> ${out} (${encoded.byteLength} B; logo ${dataUrl.length} chars, only metadata set)`);

if (process.env.INIT_OUT) {
  // Minimal LOCAL-dry-run init mirroring mainnet's shape: one balance, an
  // old-style logo entry, blackhole-ish minter, boots Locked (migration None).
  const init = {
    Init: {
      minting_account: { owner: Principal.fromText("e3mmv-5qaaa-aaaah-aadma-cai"), subaccount: [] },
      fee_collector_account: [],
      transfer_fee: 50000n,
      decimals: [8],
      max_memo_length: [256],
      token_symbol: "CLOWN",
      token_name: "Insane Clown Protocol",
      metadata: [["icrc1:logo", { Text: "data:image/jpeg;base64,OLD" }]],
      initial_balances: [[{ owner: Principal.fromText(process.env.HOLDER || "aaaaa-aa"), subaccount: [] }, 1_000_000_000n]],
      feature_flags: [{ icrc2: true }],
      archive_options: {
        num_blocks_to_archive: 2000n, max_transactions_per_response: [],
        trigger_threshold: 2000n, more_controller_ids: [], max_message_size_bytes: [2_000_000n],
        cycles_for_archive_creation: [5_000_000_000_000n], node_max_memory_size_bytes: [3_221_225_472n],
        controller_id: Principal.fromText("e3mmv-5qaaa-aaaah-aadma-cai"),
      },
      index_principal: [],
      paused: [], migration_loader: [], expected_total_supply: [], external_archives: [],
    },
  };
  const encInit = IDL.encode([LedgerArg], [init]);
  writeFileSync(process.env.INIT_OUT, Buffer.from(encInit).toString("hex"));
  console.error(`-> ${process.env.INIT_OUT} (${encInit.byteLength} B init for local dry-run)`);
}
