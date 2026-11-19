import assert from "node:assert/strict";
import { test } from "node:test";
import { BYTES_PER_MB, bytesPaidFor, costOfBytes } from "@payguard/protocol";
import { type CreditTerms, type MeterState, account, advance, assess, freshMeter, rebaseline } from "../src/meter.ts";

const MB = BYTES_PER_MB;
const PRICE = 1000n; // 0.001 tUSD8 / MB
const TICK_MS = 2000;
const terms: CreditTerms = { pricePerMB: PRICE, creditBytes: MB, deposit: 1_000_000n, graceMs: TICK_MS };

test("advance adds both directions since the last reading", () => {
  let m = freshMeter();
  m = advance(m, { rx: 100n, tx: 50n });
  m = advance(m, { rx: 300n, tx: 60n });
  assert.equal(m.billedBytes, 360n);
  assert.deepEqual(m.last, { rx: 300n, tx: 60n });
});

test("a counter that went backwards was reset: its new value is all new traffic", () => {
  let m = advance(freshMeter(), { rx: 1000n, tx: 1000n });
  m = advance(m, { rx: 40n, tx: 1500n }); // rx restarted, tx kept counting
  assert.equal(m.billedBytes, 2000n + 40n + 500n);
});

test("rebaseline after re-adding a peer keeps the bill and restarts the deltas", () => {
  let m = advance(freshMeter(), { rx: 5n * MB, tx: 0n });
  m = rebaseline(m);
  m = advance(m, { rx: 10n, tx: 0n });
  assert.equal(m.billedBytes, 5n * MB + 10n);
});

test("within paid + credit the verdict is ok", () => {
  const m: MeterState = { ...freshMeter(), billedBytes: 1n * MB }; // nothing paid, 1 MB credit
  assert.deepEqual(assess(m, 0n, terms, 0).verdict, { kind: "ok" });
  assert.equal(account(m, 0n, terms).creditLeftBytes, 0n);
});

test("over the allowance: one grace interval, then cut off", () => {
  let m: MeterState = { ...freshMeter(), billedBytes: MB + 1n };
  let r = assess(m, 0n, terms, 10_000);
  assert.deepEqual(r.verdict, { kind: "grace" });
  r = assess(r.state, 0n, terms, 10_000 + TICK_MS - 1);
  assert.deepEqual(r.verdict, { kind: "grace" });
  r = assess(r.state, 0n, terms, 10_000 + TICK_MS);
  assert.deepEqual(r.verdict, { kind: "cut_off", reason: "unpaid" });
});

test("a receipt during grace clears it", () => {
  const m: MeterState = { ...freshMeter(), billedBytes: 2n * MB };
  const r1 = assess(m, 0n, terms, 0);
  assert.deepEqual(r1.verdict, { kind: "grace" });
  const r2 = assess(r1.state, costOfBytes(MB, PRICE), terms, 1000);
  assert.deepEqual(r2.verdict, { kind: "ok" });
  assert.equal(r2.state.graceStartedAtMs, null);
});

test("credit shrinks near the deposit, and going past it cuts off without grace", () => {
  const depositBytes = bytesPaidFor(terms.deposit, PRICE); // 1000 MB
  const paidAlmostAll = terms.deposit - 500n; // pays for 999.5 MB
  const atCap: MeterState = { ...freshMeter(), billedBytes: depositBytes };
  assert.deepEqual(assess(atCap, paidAlmostAll, terms, 0).verdict, { kind: "ok" });
  assert.equal(account(atCap, paidAlmostAll, terms).creditLeftBytes, 0n);

  const past: MeterState = { ...freshMeter(), billedBytes: depositBytes + 1n };
  assert.deepEqual(assess(past, paidAlmostAll, terms, 0).verdict, { kind: "cut_off", reason: "deposit_exhausted" });
  assert.equal(account(past, terms.deposit, terms).owedAmount, terms.deposit, "owed is capped at the deposit");
});

type ClientPolicy = { everyBytes: bigint; aheadBytes: bigint; lagMs: number; stopPayingAtMs?: number };

/**
 * Runs a 10 Mbit/s peer in 100 ms steps against the daemon's 2 s meter. Every `everyBytes` of its own
 * traffic, the client signs a receipt for its traffic + `aheadBytes`; the receipt reaches the daemon
 * `lagMs` later. From `stopPayingAtMs` on it signs nothing. Returns when (if ever) it was cut off and
 * the unpaid bytes at that moment.
 */
function simulate({ everyBytes, aheadBytes, lagMs, stopPayingAtMs = Infinity }: ClientPolicy) {
  const STEP_MS = 100;
  const BYTES_PER_STEP = 125_000n; // 10 Mbit/s = 1.25 MB/s
  let meter = freshMeter();
  let traffic = 0n;
  let signedAt = -everyBytes; // traffic when the client last signed
  let paid = 0n; // the latest receipt the daemon has received
  const inFlight: Array<{ atMs: number; amount: bigint }> = [];
  for (let now = STEP_MS; now <= 120_000; now += STEP_MS) {
    traffic += BYTES_PER_STEP;
    if (now < stopPayingAtMs && traffic - signedAt >= everyBytes) {
      signedAt = traffic;
      inFlight.push({ atMs: now + lagMs, amount: costOfBytes(traffic + aheadBytes, PRICE) });
    }
    while (inFlight.length && inFlight[0]!.atMs <= now) paid = inFlight.shift()!.amount;
    if (now % TICK_MS === 0) {
      meter = advance(meter, { rx: traffic / 2n, tx: traffic - traffic / 2n });
      const r = assess(meter, paid, { ...terms, deposit: 10n ** 12n }, now);
      meter = r.state;
      if (r.verdict.kind === "cut_off") return { cutAtMs: now, unpaidBytes: meter.billedBytes - bytesPaidFor(paid, PRICE) };
    }
  }
  return { cutAtMs: null, unpaidBytes: 0n };
}

const payAfter = { everyBytes: MB / 2n, aheadBytes: 0n };
/** The policy the reference client uses: stay 0.5 MB paid ahead, re-sign every 0.25 MB. */
const payAhead = { everyBytes: MB / 4n, aheadBytes: MB / 2n };

test("paying after use every 0.5 MB only works at low latency: 1 MB credit < 0.5 MB + 1.25 MB/s × lag", () => {
  assert.equal(simulate({ ...payAfter, lagMs: 300 }).cutAtMs, null);
  assert.notEqual(simulate({ ...payAfter, lagMs: 1500 }).cutAtMs, null, "an honest client at 1.5 s latency would be cut off");
});

test("the reference client policy (0.5 MB ahead, every 0.25 MB) is never cut off at up to 1 s latency", () => {
  for (const lagMs of [0, 300, 700, 1000]) assert.equal(simulate({ ...payAhead, lagMs }).cutAtMs, null, `lag ${lagMs}`);
});

test("a client that stops paying is cut off with at most 6 MB unpaid (DAEMON.md: credit + rate × (N + grace))", () => {
  const bound = MB + 125_000n * 10n * 4n; // 1 MB + 1.25 MB/s × 4 s
  for (const policy of [payAfter, payAhead]) {
    for (const stopPayingAtMs of [5_000, 5_100, 7_300, 9_900, 30_000]) {
      const { cutAtMs, unpaidBytes } = simulate({ ...policy, lagMs: 300, stopPayingAtMs });
      assert.notEqual(cutAtMs, null, `stop at ${stopPayingAtMs}`);
      assert.ok(unpaidBytes <= bound, `stop at ${stopPayingAtMs}: ${unpaidBytes} unpaid > ${bound}`);
    }
  }
});
