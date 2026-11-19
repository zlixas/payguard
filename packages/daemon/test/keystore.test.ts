import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { decryptKeystore, readPasswordFile } from "../src/keystore.ts";
import { foundryBin } from "./helpers.ts";

const cast = foundryBin("cast");
const dir = mkdtempSync(join(tmpdir(), "payguard-keystore-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("decrypts a keystore written by `cast wallet new` to the same address", { skip: !cast && "cast not installed" }, () => {
  const password = "correct horse battery staple ü";
  execFileSync(cast!, ["wallet", "new", dir, "node", "--unsafe-password", password], { stdio: "ignore" });
  const file = join(dir, "node");
  const expected = execFileSync(cast!, ["wallet", "address", "--keystore", file, "--password", password]).toString().trim();

  const key = decryptKeystore(readFileSync(file, "utf8"), password);
  assert.equal(privateKeyToAccount(key).address, expected);

  assert.throws(() => decryptKeystore(readFileSync(file, "utf8"), `${password}x`), /wrong keystore password/);
});

test("password files lose exactly one trailing newline", () => {
  const p = join(dir, "pw");
  writeFileSync(p, "secret\n");
  assert.equal(readPasswordFile(p), "secret");
  writeFileSync(p, "secret\r\n");
  assert.equal(readPasswordFile(p), "secret");
  writeFileSync(p, " secret \n\n");
  assert.equal(readPasswordFile(p), " secret \n");
});
