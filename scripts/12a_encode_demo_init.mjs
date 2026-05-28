#!/usr/bin/env node
// Encode TokenInitArgs for the "Motoko ledger filled with real mainnet data"
// demo (scripts/12). Binary-encoded against the explicit IDL type (same reason
// as 10c: dfx textual args encode integer literals as `int`, which the wasm's
// `nat` fields reject). Writes out/demo_init.hex.
//
// Values are the REAL mainnet CLOWN config, read off iwv6l-6iaaa-aaaal-ajjjq-cai:
//   name="Insane Clown Protocol" symbol="CLOWN" decimals=8 fee=50_000
//   min_burn_amount=10_000  logo=clown-logo.jpg (byte-identical to mainnet)
//   minting_account = t5kgr-…-dae  (the admin principal; mint is code-disabled
//     in the motoko ledger regardless, exactly like mainnet)
//   total supply seeded to the live mainnet figure on the genesis holder.
//
// Env: MINTER_PRINCIPAL (genesis holder, must differ from minting_account).

import { IDL } from "@dfinity/candid";
import { Principal } from "@dfinity/principal";
import { readFileSync, writeFileSync } from "node:fs";

const MINTER = process.env.MINTER_PRINCIPAL;
if (!MINTER) { console.error("MINTER_PRINCIPAL required"); process.exit(1); }

// Real mainnet values.
const NAME = "Insane Clown Protocol";
const SYMBOL = "CLOWN";
const DECIMALS = 8;
const FEE = 50_000n;
const MIN_BURN = 10_000n;
const MAX_SUPPLY = 1_000_000_000_000_000_000n;          // original deploy max
const LIVE_SUPPLY = 99_934_223_321_996_828n;            // mainnet icrc1_total_supply
const MINTING_ACCOUNT = "t5kgr-44ker-fn3gq-uqqzo-mskle-2oqhl-dmxlo-25p4u-dbxdx-2c332-dae";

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

const logoB64 = readFileSync("clown-logo.jpg").toString("base64");
const minter = Principal.fromText(MINTER);

const record = {
  name: NAME,
  symbol: SYMBOL,
  decimals: DECIMALS,
  fee: FEE,
  logo: `data:image/jpeg;base64,${logoB64}`,
  max_supply: MAX_SUPPLY,
  // Seed the genesis holder with the live mainnet supply so icrc1_total_supply
  // matches mainnet. Genesis holder (minter) != minting_account, so it's a real
  // holder whose later transfers succeed (not a disabled mint).
  initial_balances: [[{ owner: minter, subaccount: [] }, LIVE_SUPPLY]],
  min_burn_amount: MIN_BURN,
  minting_account: [{ owner: Principal.fromText(MINTING_ACCOUNT), subaccount: [] }],
  advanced_settings: [],
  migration_controller: [],
};

const type = TokenInitArgs({ IDL });
const encoded = IDL.encode([type], [record]);
writeFileSync("out/demo_init.hex", Buffer.from(encoded).toString("hex"));
console.error(`-> out/demo_init.hex (${encoded.byteLength} bytes; supply=${LIVE_SUPPLY}, minting_account=${MINTING_ACCOUNT})`);
