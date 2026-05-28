#!/usr/bin/env node
// Encode the ORIGINAL (main-branch) TokenInitArgs to a hex blob, so we can
// install the original wasm with `--argument-type raw` and bypass dfx's candid
// inference (which uses the *current* project's candid — with migration_controller
// — and mismatches the original wasm). Writes out/init_original.hex.
//
// Env: MINTER_PRINCIPAL (required), FEE, MAX_SUPPLY, MIN_BURN.

import { IDL } from "@dfinity/candid";
import { Principal } from "@dfinity/principal";
import { readFileSync, writeFileSync } from "node:fs";

const MINTER = process.env.MINTER_PRINCIPAL;
if (!MINTER) { console.error("MINTER_PRINCIPAL required"); process.exit(1); }
const FEE = BigInt(process.env.FEE || "50000");
const MAX_SUPPLY = BigInt(process.env.MAX_SUPPLY || "1000000000000000000");
const MIN_BURN = BigInt(process.env.MIN_BURN || "10000");

// Original main-branch TokenInitArgs (NO migration_controller).
const OriginalTokenInitArgs = ({ IDL }) => {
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
  });
};

const logoB64 = readFileSync("clown-logo.jpg").toString("base64");
const minter = Principal.fromText(MINTER);
// The genesis holder must NOT be the minting account: in ICRC-1, a transfer
// whose `from` is the minting account is a MINT, and the original CLOWN
// hard-disables minting. So the genesis holder (`minter`) would be unable to
// distribute. Point minting_account at the blackhole (unspendable) instead —
// `minter` becomes an ordinary holder of max_supply whose transfers succeed,
// and minting stays effectively disabled (nobody controls the blackhole).
const BLACKHOLE = Principal.fromText(process.env.BLACKHOLE || "e3mmv-5qaaa-aaaah-aadma-cai");

const record = {
  name: "Insane Clown Protocol",
  symbol: "CLOWN",
  decimals: 8,
  fee: FEE,
  logo: `data:image/jpeg;base64,${logoB64}`,
  max_supply: MAX_SUPPLY,
  initial_balances: [[{ owner: minter, subaccount: [] }, MAX_SUPPLY]],
  min_burn_amount: MIN_BURN,
  minting_account: [{ owner: BLACKHOLE, subaccount: [] }],
  advanced_settings: [],
};

const type = OriginalTokenInitArgs({ IDL });
const encoded = IDL.encode([type], [record]);
writeFileSync("out/init_original.hex", Buffer.from(encoded).toString("hex"));
console.error(`-> out/init_original.hex (${encoded.byteLength} bytes; logo ${logoB64.length} b64 chars)`);
