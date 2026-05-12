import { HttpAgent } from "@dfinity/agent";
import { Secp256k1KeyIdentity } from "@dfinity/identity-secp256k1";
import { Ed25519KeyIdentity } from "@dfinity/identity";
import { Principal } from "@dfinity/principal";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

export const LOCAL_HOST = process.env.IC_HOST || "http://127.0.0.1:4943";

export async function localAgent(identity) {
  const agent = new HttpAgent({ host: LOCAL_HOST, identity });
  if (LOCAL_HOST.includes("127.0.0.1") || LOCAL_HOST.includes("localhost")) {
    await agent.fetchRootKey();
  }
  return agent;
}

export function loadDfxIdentity(name) {
  const home = process.env.HOME;
  const pemPath = `${home}/.config/dfx/identity/${name}/identity.pem`;
  const pem = readFileSync(pemPath, "utf8");
  if (pem.includes("EC PRIVATE KEY")) {
    return Secp256k1KeyIdentity.fromPem(pem);
  }
  return Ed25519KeyIdentity.fromPem(pem);
}

export function dfxCanisterId(name, network = "local") {
  const args = network === "local" ? ["canister", "id", name] : ["canister", "--network", network, "id", name];
  const out = execSync(`dfx ${args.join(" ")}`, { encoding: "utf8" }).trim();
  return Principal.fromText(out);
}

export function randomEd25519() {
  return Ed25519KeyIdentity.generate(randomBytes(32));
}

export function principalText(p) {
  return p instanceof Principal ? p.toText() : Principal.from(p).toText();
}

export function accountKey({ owner, subaccount }) {
  const sub = subaccount && subaccount.length ? Buffer.from(subaccount).toString("hex") : "";
  return `${principalText(owner)}#${sub}`;
}

export function parseAccountKey(key) {
  const [owner, sub] = key.split("#");
  return {
    owner: Principal.fromText(owner),
    subaccount: sub ? [Array.from(Buffer.from(sub, "hex"))] : [],
  };
}
