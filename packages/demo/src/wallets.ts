// Testnet demo, run on your machine (not in Docker):  node packages/demo/src/wallets.ts
// Creates one throwaway wallet per agent as an encrypted keystore in demo/.wallets/, with one random
// password in demo/secrets/agents.pass (both gitignored, 0600). Sends nothing. Re-running keeps the
// existing wallets and just prints their addresses.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { decryptKeystore, encryptKeystore, readPasswordFile } from "@payguard/protocol";
import { loadRoster } from "./common.ts";

export const DEMO_DIR = fileURLToPath(new URL("../../../demo/", import.meta.url));
export const WALLETS = `${DEMO_DIR}.wallets`;
export const AGENTS_PASSWORD = `${DEMO_DIR}secrets/agents.pass`;

/** The agents' addresses, from their keystores. */
export function agentAddresses(): Map<string, `0x${string}`> {
  const password = readPasswordFile(AGENTS_PASSWORD);
  const roster = loadRoster(`${DEMO_DIR}agents.json`);
  return new Map(
    roster.agents.map((a) => [a.id, privateKeyToAccount(decryptKeystore(readFileSync(`${WALLETS}/${a.id}.json`, "utf8"), password)).address]),
  );
}

if (import.meta.main) {
  mkdirSync(WALLETS, { recursive: true, mode: 0o700 });
  mkdirSync(`${DEMO_DIR}secrets`, { recursive: true, mode: 0o700 });
  if (!existsSync(AGENTS_PASSWORD)) writeFileSync(AGENTS_PASSWORD, randomBytes(24).toString("hex"), { mode: 0o600 });
  const password = readPasswordFile(AGENTS_PASSWORD);
  for (const a of loadRoster(`${DEMO_DIR}agents.json`).agents) {
    const file = `${WALLETS}/${a.id}.json`;
    if (!existsSync(file)) writeFileSync(file, encryptKeystore(generatePrivateKey(), password), { mode: 0o600 });
  }
  for (const [id, address] of agentAddresses()) console.log(`${id.padEnd(9)} ${address}`);
}
