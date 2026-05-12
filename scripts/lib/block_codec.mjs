// Adapter that converts a Motoko-side T.Transaction (from snapshot.ndjson) into the
// rust ledger's EncodedBlock format (CBOR-encoded Block per ICRC-1's representation-
// independent hash spec; see rs/ledger_suite/icrc1/src/hash.rs in dfinity/ic).
//
// STATUS: stub. The exact byte-level layout depends on the rust ledger version that
// the import_blocks endpoint is built against. Wire this up once the patched ledger
// is built (scripts/05c1) — at that point you'll have a `vendor/ledger-patched.did`
// and can derive the Block candid type, then encode each tx as:
//
//   Block = record {
//     parent_hash : opt blob;     // null on first; ledger fills it in on subsequent
//     timestamp   : nat64;
//     transaction : record {
//       op : variant { Mint | Burn | Transfer = ... };
//       memo : opt blob;
//       created_at_time : opt nat64;
//     };
//     effective_fee : opt nat;
//     fee_collector : opt account;
//     fee_collector_block_index : opt nat64;
//   };
//
// then CBOR-encode using the ledger's representation-independent hash CBOR rules
// (sorted map keys, no floats/null/bool). The dfinity/ic crate `ic-icrc1` exposes
// `Block::encode()` — easiest path is to either:
//   (a) wire @dfinity/candid with the patched .did and let it encode for you, or
//   (b) write a small CBOR encoder following the rules in
//       rs/ledger_suite/icrc1/src/hash.rs.

export function encodeBlock(tx) {
  throw new Error(
    "encodeBlock is a stub. See scripts/lib/block_codec.mjs and patches/BUILD.md " +
    "for the format. Path C requires wiring this up against the patched ledger's " +
    "candid; until then, use Path A (scripts/05a_migrate_balances.mjs).",
  );
}
