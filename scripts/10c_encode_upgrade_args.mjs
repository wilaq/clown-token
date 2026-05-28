#!/usr/bin/env node
// Binary-encode the NEW TokenInitArgs (WITH migration_controller) to a hex blob
// so the in-place upgrade can `dfx canister install --mode upgrade
// --argument-type raw` and bypass dfx's textual candid inference.
//
// WHY: passing the args as candid TEXT via --argument-file makes dfx encode the
// bare integer literals (fee/max_supply/min_burn_amount) as `int`. The new wasm
// decodes its init record with those fields typed `nat`, and `int` is not a
// subtype of `nat`, so post_upgrade traps with
//   'IDL error: unexpected IDL type when parsing Nat'
// (observed at the upgrade gate). Encoding against the explicit IDL type here
// emits `nat` and the decode succeeds. Same fix as 09a for the original install.
//
// On upgrade the stable `token` record (balances, supply, logo) is PRESERVED,
// so every field except migration_controller is decoded-then-discarded — we
// still pass valid values. migration_controller is the one field that matters:
// it initializes the new top-level `_migration_controller` stable var.
//
// Env: ORCH_ID (required — migration controller principal), FEE, MAX_SUPPLY,
//      MIN_BURN, MIGRATION_EXPORTERS (optional comma-sep list of audit
//      principals authorized to call list_balances / count_balances).

import { IDL } from "@dfinity/candid";
import { Principal } from "@dfinity/principal";
import { writeFileSync } from "node:fs";

const ORCH = process.env.ORCH_ID;
if (!ORCH) { console.error("ORCH_ID required"); process.exit(1); }
const FEE = BigInt(process.env.FEE || "50000");
const MAX_SUPPLY = BigInt(process.env.MAX_SUPPLY || "1000000000000000000");
const MIN_BURN = BigInt(process.env.MIN_BURN || "10000");
const EXPORTERS_RAW = (process.env.MIGRATION_EXPORTERS || "").trim();
const EXPORTERS = EXPORTERS_RAW
  ? EXPORTERS_RAW.split(",").map((s) => s.trim()).filter(Boolean).map((p) => Principal.fromText(p))
  : [];

// NEW (migration-test-suite) TokenInitArgs: original shape + migration_controller
// + migration_exporters (added in the multi-exporter + smarter-list_balances refactor).
const NewTokenInitArgs = ({ IDL }) => {
  const Subaccount = IDL.Vec(IDL.Nat8);
  const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(Subaccount) });
  const AdvancedSettings = IDL.Record({
    burned_tokens: IDL.Nat,
    transaction_window: IDL.Nat64,
    permitted_drift: IDL.Nat64,
  });
  return IDL.Record({
    name: IDL.Text,
    symbol: IDL.Text,
    decimals: IDL.Nat8,
    fee: IDL.Nat,
    logo: IDL.Text,
    max_supply: IDL.Nat,
    initial_balances: IDL.Vec(IDL.Tuple(Account, IDL.Nat)),
    min_burn_amount: IDL.Nat,
    minting_account: IDL.Opt(Account),
    advanced_settings: IDL.Opt(AdvancedSettings),
    migration_controller: IDL.Opt(IDL.Principal),
    migration_exporters: IDL.Opt(IDL.Vec(IDL.Principal)),
  });
};

const record = {
  name: "Insane Clown Protocol",
  symbol: "CLOWN",
  decimals: 8,
  fee: FEE,
  logo: "", // ignored on upgrade: token._logo is preserved from stable memory
  max_supply: MAX_SUPPLY,
  initial_balances: [], // ignored on upgrade: balances are preserved
  min_burn_amount: MIN_BURN,
  minting_account: [], // ignored on upgrade
  advanced_settings: [],
  migration_controller: [Principal.fromText(ORCH)],
  // opt vec principal: empty list ⇒ pass [[]]] (Some(empty vec)); want to leave
  // existing exporters untouched on upgrade ⇒ [] (None). For first install of
  // the migration-endpoints build (proposal #1) you typically pass Some(list).
  migration_exporters: EXPORTERS.length > 0 ? [EXPORTERS] : [],
};

const type = NewTokenInitArgs({ IDL });
const encoded = IDL.encode([type], [record]);
writeFileSync("out/upgrade_args.hex", Buffer.from(encoded).toString("hex"));
console.error(
  `-> out/upgrade_args.hex (${encoded.byteLength} bytes; migration_controller=${ORCH}` +
  (EXPORTERS.length ? `; migration_exporters=${EXPORTERS.length}` : "; migration_exporters=unchanged") +
  `)`
);
