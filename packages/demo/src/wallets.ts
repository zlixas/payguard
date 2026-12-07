// Testnet demo, run on your machine (not in Docker):  node packages/demo/src/wallets.ts
// Creates one throwaway wallet per agent: an encrypted keystore in demo/.wallets/agent-N.json with its
// own random password in demo/secrets/agent-N.pass (all gitignored, 0600), plus the public address
// list demo/.wallets/addresses.json. Each agent container gets only its own keystore and password, so
// one agent (an attacker, say) can never unlock another's wallet. Sends nothing; re-running keeps the
// wallets and their addresses.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { decryptKeystore, encryptKeystore, readPasswordFile } from "@payguard/protocol";
import { loadRoster } from "./common.ts";

export const DEMO_DIR = fileURLToPath(new URL("../../../demo/", import.meta.url));
export const WALLETS = `${DEMO_DIR}.wallets`;
export const ADDRESSES = `${WALLETS}/addresses.json`;
const SECRETS = `${DEMO_DIR}secrets`;
/** The first version used one password for all agents; its wallets are re-encrypted, then it is deleted. */
const SHARED_PASSWORD = `${SECRETS}/agents.pass`;

/** The agents' public addresses (no keys needed). */
export function agentAddresses(path = ADDRESSES): Map<string, Address> {
  return new Map(Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, Address>));
}

if (import.meta.main) {
  mkdirSync(WALLETS, { recursive: true, mode: 0o700 });
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  const addresses: Record<string, Address> = {};
  for (const a of loadRoster(`${DEMO_DIR}agents.json`).agents) {
    const file = `${WALLETS}/${a.id}.json`;
    const passFile = `${SECRETS}/${a.id}.pass`;
    let key = existsSync(file) && existsSync(passFile) ? decryptKeystore(readFileSync(file, "utf8"), readPasswordFile(passFile)) : undefined;
    if (!key && existsSync(file) && existsSync(SHARED_PASSWORD)) key = decryptKeystore(readFileSync(file, "utf8"), readPasswordFile(SHARED_PASSWORD));
    if (!existsSync(passFile) || !key) {
      key ??= generatePrivateKey();
      writeFileSync(passFile, randomBytes(24).toString("hex"), { mode: 0o600 });
      writeFileSync(file, encryptKeystore(key, readPasswordFile(passFile)), { mode: 0o600 });
    }
    addresses[a.id] = privateKeyToAccount(key).address;
  }
  rmSync(SHARED_PASSWORD, { force: true });
  writeFileSync(ADDRESSES, `${JSON.stringify(addresses, null, 2)}\n`, { mode: 0o644 });
  for (const [id, address] of Object.entries(addresses)) console.log(`${id.padEnd(9)} ${address}`);
}
