import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export function ensureDir(path) {
  const d = dirname(path);
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

export function openNdjson(path) {
  ensureDir(path);
  const stream = createWriteStream(path, { flags: "a" });
  return {
    write(obj) {
      stream.write(JSON.stringify(obj, replacer) + "\n");
    },
    async close() {
      return new Promise((res) => stream.end(res));
    },
  };
}

export function readNdjson(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

function replacer(_k, v) {
  if (typeof v === "bigint") return v.toString() + "n";
  if (v instanceof Uint8Array) return { __u8a: Array.from(v) };
  return v;
}

export function reviveBig(v) {
  if (typeof v === "string" && /^-?\d+n$/.test(v)) return BigInt(v.slice(0, -1));
  return v;
}

export function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function ts() {
  return new Date().toISOString();
}

export function log(msg) {
  process.stderr.write(`[${ts()}] ${msg}\n`);
}
