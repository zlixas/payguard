import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { decryptKeystore, encryptKeystore } from "../src/keystore.ts";

const dir = mkdtempSync(join(tmpdir(), "payguard-ks-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function cast(): string | undefined {
  try {
    execFileSync("cast", ["--version"], { stdio: "ignore" });
    return "cast";
  } catch {
    const p = join(homedir(), ".foundry", "bin", "cast");
    return existsSync(p) ? p : undefined;
  }
}

test("encryptKeystore round-trips, and a wrong password is refused", () => {
  const key = generatePrivateKey();
  const json = encryptKeystore(key, "demo password ü", 1024);
  assert.equal(decryptKeystore(json, "demo password ü"), key);
  assert.throws(() => decryptKeystore(json, "demo password u"), /wrong keystore password/);
  assert.equal(JSON.parse(json).address, privateKeyToAccount(key).address.slice(2).toLowerCase());
});

test("cast opens a keystore written by encryptKeystore", { skip: !cast() && "cast not installed" }, () => {
  const key = generatePrivateKey();
  const file = join(dir, "demo-agent");
  writeFileSync(file, encryptKeystore(key, "pw"));
  const address = execFileSync(cast()!, ["wallet", "address", "--keystore", file, "--password", "pw"]).toString().trim();
  assert.equal(address, privateKeyToAccount(key).address);
});
