#!/usr/bin/env node
// Synthetic-history rehearsal step 6 (verify prep): consume the holder list
// 15a_install_mocks.mjs wrote into out/synthetic_rehearsal.json and emit
// out/pre_upgrade_state.json so 11_verify_post_migration's per-holder
// balance check has something to diff against.

import { writeFileSync, readFileSync } from "node:fs";
import { log } from "./lib/io.mjs";

async function main() {
  const summary = JSON.parse(readFileSync("out/synthetic_rehearsal.json", "utf8"));
  const seedBal = BigInt(summary.holder_seed_balance);

  const balances = {};
  for (const principalText of summary.holder_principals) {
    balances[principalText] = seedBal.toString();
  }
  const totalSupply = (BigInt(summary.holder_principals.length) * seedBal).toString();
  if (totalSupply !== summary.total_supply) {
    log(`WARN: synthesized supply ${totalSupply} != mock_source total_supply ${summary.total_supply}`);
  }

  writeFileSync(
    "out/pre_upgrade_state.json",
    JSON.stringify({
      canister_id: summary.mock_source_clown_id,
      total_supply: totalSupply,
      has_logo: true, // 15a always bakes a synthetic logo blob
      holders_checked: summary.holder_principals.length,
      holders_nonzero: summary.holder_principals.length,
      balances,
    }, null, 2),
  );
  log(`-> out/pre_upgrade_state.json (${summary.holder_principals.length} holders, supply=${totalSupply})`);
}

main().catch((e) => { log(`FATAL: ${e?.stack || e}`); process.exit(1); });
