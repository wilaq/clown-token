#!/usr/bin/env node
// Cross-check two or more `out/audit_export_*.json` files (produced by 13a)
// to confirm independent audit principals pulled byte-identical snapshots.
// This is the "we check whether it's correct separate from each other" step
// of the production runbook — done BEFORE the DAO hands control to the
// orchestrator. PASS ⇒ the migration-endpoints export mechanism is sound;
// FAIL ⇒ stop, don't proceed to step D.
//
// Identifies discrepancies (per-row diff up to FIRST_N) and reports the
// supply-vs-summed invariant on each export.

import { readdirSync, readFileSync } from "node:fs";

const FIRST_N = 5;

function loadExports() {
  return readdirSync("out")
    .filter((f) => /^audit_export_.*\.json$/.test(f))
    .map((f) => ({ file: f, ...JSON.parse(readFileSync(`out/${f}`, "utf8")) }))
    .sort((a, b) => a.audit_identity.localeCompare(b.audit_identity));
}

function main() {
  const exports_ = loadExports();
  if (exports_.length < 2) {
    console.error(`[cross-check] need ≥2 audit exports, found ${exports_.length}`);
    process.exit(2);
  }

  console.log(`[cross-check] inspecting ${exports_.length} exports:`);
  for (const e of exports_) {
    const summedEqSupply = e.sum === e.declared_total_supply;
    console.log(
      `  ${e.audit_identity}  rows=${e.rows}  sum=${e.sum}  ` +
        `count_balances=${e.declared_count_balances}  supply=${e.declared_total_supply}  ` +
        `sum==supply? ${summedEqSupply ? "yes" : "NO"}  sha=${e.sha256_sorted_entries.slice(0, 16)}`
    );
  }

  const ref = exports_[0];
  let allMatch = true;
  const mismatches = [];
  for (const e of exports_.slice(1)) {
    const same = {
      rows: e.rows === ref.rows,
      sum: e.sum === ref.sum,
      sha: e.sha256_sorted_entries === ref.sha256_sorted_entries,
      count_balances: e.declared_count_balances === ref.declared_count_balances,
    };
    const ok = Object.values(same).every(Boolean);
    if (!ok) {
      allMatch = false;
      // Find first per-row diff for diagnostic.
      const diffs = [];
      for (let i = 0; i < Math.min(ref.entries.length, e.entries.length); i++) {
        const a = ref.entries[i];
        const b = e.entries[i];
        if (a.owner !== b.owner || a.subaccount !== b.subaccount || a.balance !== b.balance) {
          diffs.push({ index: i, ref: a, [e.audit_identity]: b });
          if (diffs.length >= FIRST_N) break;
        }
      }
      mismatches.push({ a: ref.audit_identity, b: e.audit_identity, same, first_diffs: diffs });
    }
  }

  if (allMatch) {
    console.log(`[cross-check] PASS — all ${exports_.length} exports agree (rows + sum + sha256 + count_balances)`);
    process.exit(0);
  } else {
    console.log(`[cross-check] FAIL`);
    for (const m of mismatches) {
      console.log(`  ${m.a} vs ${m.b}: same=${JSON.stringify(m.same)}`);
      for (const d of m.first_diffs) {
        console.log(`    diff[${d.index}]: ref=${JSON.stringify(d.ref)} other=${JSON.stringify(d[m.b])}`);
      }
    }
    process.exit(1);
  }
}

main();
