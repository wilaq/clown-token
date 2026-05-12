#!/usr/bin/env node
// Diff the snapshot against the tx_log to identify drift symptoms.
// Outputs out/04_diff.json with:
//   - archive_walk_gap: indices that are reachable via the ledger but not via any archive walk
//   - missing_indices: indices in [0, total_tx) that aren't in snapshot at all (true loss)
//   - tx_log_unmatched: tx_log entries that don't appear in snapshot

import { readNdjson, log } from "./lib/io.mjs";
import { readFileSync, writeFileSync } from "node:fs";

function main() {
  const snapshot = readNdjson("out/snapshot.ndjson");
  const txLog = readNdjson("out/tx_log.ndjson");
  const summary = JSON.parse(readFileSync("out/04_summary.json", "utf8"));

  const byIndex = new Map();
  for (const tx of snapshot) byIndex.set(parseInt(tx.index, 10), tx);

  const allIndices = [...byIndex.keys()].sort((a, b) => a - b);
  const archiveIndices = new Set(snapshot.filter((t) => t.source === "archive").map((t) => parseInt(t.index, 10)));
  const ledgerIndices = new Set(snapshot.filter((t) => t.source !== "archive").map((t) => parseInt(t.index, 10)));

  const totalTx = summary.total_tx;
  const missing = [];
  for (let i = 0; i < totalTx; i++) if (!byIndex.has(i)) missing.push(i);

  const archiveWalkGap = [];
  for (let i = 0; i < totalTx; i++) {
    if (ledgerIndices.has(i) && !archiveIndices.has(i)) archiveWalkGap.push(i);
  }

  const txLogIndices = new Set(txLog.map((t) => parseInt(t.block_index, 10)));
  const unmatched = [...txLogIndices].filter((i) => !byIndex.has(i));

  const result = {
    total_tx: totalTx,
    archive_stored_txs: summary.archive_stored_txs,
    snapshot_size: snapshot.length,
    archive_chain_size: archiveIndices.size,
    ledger_only_size: ledgerIndices.size,
    archive_walk_gap_count: archiveWalkGap.length,
    archive_walk_gap_sample: archiveWalkGap.slice(0, 20),
    missing_indices_count: missing.length,
    missing_indices_sample: missing.slice(0, 20),
    tx_log_unmatched_count: unmatched.length,
    tx_log_unmatched_sample: unmatched.slice(0, 20),
    drift_reproduced:
      // we expect: total_tx >= 2000 AND archive walk returned 0 (or fewer than total).
      totalTx >= 2000 && archiveIndices.size < totalTx,
  };

  writeFileSync("out/04_diff.json", JSON.stringify(result, null, 2));
  log(`-> out/04_diff.json`);
  log(`drift_reproduced=${result.drift_reproduced} archive_walk_gap=${archiveWalkGap.length} missing=${missing.length}`);
}

main();
