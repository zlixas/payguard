import assert from "node:assert/strict";
import { test } from "node:test";
import { receiptRequest, sessionRequest, uintString } from "../src/api.ts";

const SIG = `0x${"11".repeat(65)}`;
const KEY = "HIgo9xNzJMWLKASShiTqIybxZ0U3wGLiUeJ1PKf8ykw=";

test("uintString parses decimal strings into bigints, up to uint256", () => {
  assert.equal(uintString.parse("0"), 0n);
  assert.equal(uintString.parse("500000"), 500_000n);
  assert.equal(uintString.parse((2n ** 256n - 1n).toString()), 2n ** 256n - 1n);
  for (const bad of ["", "-1", "01", "1.5", "1e6", "0x10", " 1", (2n ** 256n).toString(), "9".repeat(79)]) {
    assert.equal(uintString.safeParse(bad).success, false, bad);
  }
});

test("a receipt request parses, and extra fields are rejected", () => {
  const ok = receiptRequest.parse({ channelId: "1", cumulativeAmount: "500000", signature: SIG });
  assert.deepEqual(ok, { channelId: 1n, cumulativeAmount: 500_000n, signature: SIG });

  assert.equal(receiptRequest.safeParse({ channelId: "1", cumulativeAmount: "5", signature: SIG, extra: 1 }).success, false);
  assert.equal(receiptRequest.safeParse({ channelId: 1, cumulativeAmount: "5", signature: SIG }).success, false);
  assert.equal(receiptRequest.safeParse({ channelId: "1", cumulativeAmount: "5", signature: SIG.slice(0, -2) }).success, false);
});

test("a session request needs a canonical WireGuard key and an integer issuedAt", () => {
  const base = { channelId: "3", wgPublicKey: KEY, issuedAt: 1_795_000_000, signature: SIG };
  assert.equal(sessionRequest.safeParse(base).success, true);
  assert.equal(sessionRequest.safeParse({ ...base, wgPublicKey: `${KEY.slice(0, 42)}x=` }).success, false);
  assert.equal(sessionRequest.safeParse({ ...base, issuedAt: 1.5 }).success, false);
  assert.equal(sessionRequest.safeParse({ ...base, issuedAt: -1 }).success, false);
  assert.equal(
    sessionRequest.safeParse({ ...base, latestReceipt: { channelId: "3", cumulativeAmount: "10", signature: SIG } }).success,
    true,
  );
});
