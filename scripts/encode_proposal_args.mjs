#!/usr/bin/env node
// One-shot encoder for the SNS proposal #1 upgrade args of iwv6l-…-cai.
// Encodes TokenInitArgs against the migration-endpoints branch types
// (no migration_exporters; that field was removed). For upgrade the stable
// `token` record is preserved, so every field except `migration_controller`
// is decoded-then-discarded — we still pass valid values.
//
// migration_controller = the launch principal, so it's recorded on-chain as
// the delegated pauser (the launch identity is ALSO authorized via the
// hardcoded LAUNCH_PRINCIPAL constant; this just makes the delegation
// explicit in the upgrade-arg trail).

import { IDL } from "@dfinity/candid";
import { Principal } from "@dfinity/principal";
import { writeFileSync } from "node:fs";

const LAUNCH = "odoge-dr36c-i3lls-orjen-eapnp-now2f-dj63m-3bdcd-nztox-5gvzy-sqe";

const TokenInitArgs = ({ IDL }) => {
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
  });
};

// Upgrade args: only migration_controller actually drives state change; the
// rest is preserved across upgrade (stable `token` record).
const record = {
  name: "Insane Clown Protocol",
  symbol: "CLOWN",
  decimals: 8,
  fee: 50_000n,
  logo: "",
  max_supply: 1_000_000_000_000_000_000n,
  initial_balances: [],
  min_burn_amount: 10_000n,
  minting_account: [],
  advanced_settings: [],
  migration_controller: [Principal.fromText(LAUNCH)],
};

const type = TokenInitArgs({ IDL });
const encoded = IDL.encode([type], [record]);
const outPath = process.argv[2] || "/tmp/upgrade_args.hex";
writeFileSync(outPath, Buffer.from(encoded).toString("hex"));
console.error(`-> ${outPath} (${encoded.byteLength} bytes; migration_controller=${LAUNCH})`);
