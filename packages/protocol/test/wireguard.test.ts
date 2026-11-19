import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes32ToWgKey, isWgKey, wgKeyToBytes32 } from "../src/wireguard.ts";

// A key in the format `wg genkey | wg pubkey` prints.
const KEY = "HIgo9xNzJMWLKASShiTqIybxZ0U3wGLiUeJ1PKf8ykw=";

test("a WireGuard key round-trips through bytes32", () => {
  const hex = wgKeyToBytes32(KEY);
  assert.match(hex, /^0x[0-9a-f]{64}$/);
  assert.equal(bytes32ToWgKey(hex), KEY);
});

test("non-canonical, malformed and zero keys are rejected", () => {
  const nonCanonical = `${KEY.slice(0, 42)}x=`; // last character has its unused low bits set
  const bad = [
    nonCanonical,
    KEY.slice(0, -1), // no padding
    `${KEY}=`,
    `${KEY.slice(0, 10)}-${KEY.slice(11)}`, // "-" is base64url, not standard base64
    ` ${KEY}`,
    "",
    `${"A".repeat(43)}=`, // all-zero key
  ];
  for (const key of bad) {
    assert.equal(isWgKey(key), false, key);
    assert.throws(() => wgKeyToBytes32(key));
  }
});

test("bytes32ToWgKey only takes exactly 32 bytes", () => {
  assert.throws(() => bytes32ToWgKey(`0x${"ab".repeat(31)}`));
  assert.throws(() => bytes32ToWgKey(`0x${"ab".repeat(33)}`));
});
