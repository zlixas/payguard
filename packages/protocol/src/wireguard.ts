import { type Hex, bytesToHex, hexToBytes, isHex, size } from "viem";

// A WireGuard key is 32 bytes in standard base64: 43 characters plus "=". The last character
// carries 2 unused bits that must be zero, so only 16 characters are allowed there. Accepting
// only this canonical form means every key has exactly one text spelling.
const WG_KEY_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

const ZERO_KEY: Hex = `0x${"00".repeat(32)}`;

export function isWgKey(key: string): boolean {
  return WG_KEY_RE.test(key) && wgKeyBytes(key) !== ZERO_KEY;
}

/** base64 WireGuard key → bytes32, the form signed in a Session. */
export function wgKeyToBytes32(key: string): Hex {
  if (!isWgKey(key)) throw new Error("not a canonical, non-zero WireGuard key");
  return wgKeyBytes(key);
}

/** bytes32 → base64 WireGuard key, the form `wg` expects. */
export function bytes32ToWgKey(value: Hex): string {
  if (!isHex(value, { strict: true }) || size(value) !== 32) throw new Error("expected 32 bytes");
  return btoa(String.fromCharCode(...hexToBytes(value)));
}

function wgKeyBytes(key: string): Hex {
  return bytesToHex(Uint8Array.from(atob(key), (c) => c.charCodeAt(0)));
}
