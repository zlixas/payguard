import assert from "node:assert/strict";
import { test } from "node:test";
import { BYTES_PER_MB, bytesPaidFor, costOfBytes } from "../src/pricing.ts";

const PRICE = 1000n; // 0.001 tUSD8 per MB, the default

test("default price: 1 MB costs 0.001 tUSD8 and 1 tUSD8 buys 1000 MB", () => {
  assert.equal(costOfBytes(BYTES_PER_MB, PRICE), 1000n);
  assert.equal(bytesPaidFor(1_000_000n, PRICE), 1000n * BYTES_PER_MB);
  assert.equal(bytesPaidFor(500_000n, PRICE), 500n * BYTES_PER_MB); // the smoke-test receipt
});

test("cost rounds up and coverage rounds down, both in the provider's favour", () => {
  assert.equal(costOfBytes(0n, PRICE), 0n);
  assert.equal(costOfBytes(1n, PRICE), 1n);
  assert.equal(costOfBytes(1000n, PRICE), 1n);
  assert.equal(costOfBytes(1001n, PRICE), 2n);
  assert.equal(bytesPaidFor(1n, PRICE), 1000n);
});

test("paying costOfBytes(b) always covers b, and never covers more than one base unit extra", () => {
  for (const price of [1n, 7n, 1000n, 123_457n, 10n ** 12n]) {
    for (let i = 0; i < 500; i++) {
      const bytes = BigInt(Math.floor(Math.random() * 1e12));
      const cost = costOfBytes(bytes, price);
      assert.ok(bytesPaidFor(cost, price) >= bytes, `price ${price}, bytes ${bytes}`);
      if (cost > 0n) assert.ok(bytesPaidFor(cost - 1n, price) < bytes, `price ${price}, bytes ${bytes}`);
    }
  }
});

test("zero or negative prices and negative values are rejected", () => {
  assert.throws(() => costOfBytes(1n, 0n), RangeError);
  assert.throws(() => bytesPaidFor(1n, -1n), RangeError);
  assert.throws(() => costOfBytes(-1n, PRICE), RangeError);
});
