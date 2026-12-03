// Decrypts a Web3 Secret Storage (v3) keystore, the format `cast wallet new` writes:
// scrypt derives a key from the password, AES-128-CTR encrypts the private key, and
// keccak256(derivedKey[16..32] ++ ciphertext) is the MAC that detects a wrong password.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { type Hex, hexToBytes, keccak256 } from "viem";
import { privateKeyToAddress } from "viem/accounts";

type KeystoreV3 = {
  version: number;
  crypto: {
    cipher: string;
    cipherparams: { iv: string };
    ciphertext: string;
    kdf: string;
    kdfparams: { dklen: number; n: number; p: number; r: number; salt: string };
    mac: string;
  };
};

export function decryptKeystore(json: string, password: string): Hex {
  const ks = JSON.parse(json) as KeystoreV3;
  const c = ks.crypto;
  if (ks.version !== 3) throw new Error("only v3 keystores are supported");
  if (c.kdf !== "scrypt") throw new Error(`unsupported kdf ${c.kdf}`);
  if (c.cipher !== "aes-128-ctr") throw new Error(`unsupported cipher ${c.cipher}`);
  const { n, r, p, dklen, salt } = c.kdfparams;
  if (dklen < 32) throw new Error("dklen must be at least 32");

  const derived = scryptSync(Buffer.from(password, "utf8"), Buffer.from(salt, "hex"), dklen, {
    N: n,
    r,
    p,
    maxmem: 256 * n * r,
  });
  const ciphertext = Buffer.from(c.ciphertext, "hex");
  const mac = Buffer.from(keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])).slice(2), "hex");
  const expected = Buffer.from(c.mac, "hex");
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) {
    throw new Error("wrong keystore password (MAC mismatch)");
  }
  const decipher = createDecipheriv("aes-128-ctr", derived.subarray(0, 16), Buffer.from(c.cipherparams.iv, "hex"));
  const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (key.length !== 32) throw new Error("decrypted key is not 32 bytes");
  return `0x${key.toString("hex")}`;
}

/**
 * Writes a v3 keystore that `cast wallet` and decryptKeystore() can open. Used for the throwaway
 * wallets of the Docker demo, so the daemon and the client load every key the same way.
 * `n` is scrypt's cost: the 2^13 default matches what Foundry writes.
 */
export function encryptKeystore(privateKey: Hex, password: string, n = 8192): string {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const derived = scryptSync(Buffer.from(password, "utf8"), salt, 32, { N: n, r: 8, p: 1, maxmem: 256 * n * 8 });
  const cipher = createCipheriv("aes-128-ctr", derived.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(hexToBytes(privateKey)), cipher.final()]);
  const mac = keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])).slice(2);
  return JSON.stringify({
    version: 3,
    id: randomUUID(),
    address: privateKeyToAddress(privateKey).slice(2).toLowerCase(),
    crypto: {
      cipher: "aes-128-ctr",
      cipherparams: { iv: iv.toString("hex") },
      ciphertext: ciphertext.toString("hex"),
      kdf: "scrypt",
      kdfparams: { dklen: 32, n, p: 1, r: 8, salt: salt.toString("hex") },
      mac,
    },
  });
}

/** Reads a password file, dropping one trailing newline (editors and `echo` add it). */
export function readPasswordFile(path: string): string {
  return readFileSync(path, "utf8").replace(/\r?\n$/, "");
}
