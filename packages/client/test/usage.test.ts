import assert from "node:assert/strict";
import { test } from "node:test";
import { BYTES_PER_MB, bytesPaidFor, costOfBytes } from "@payguard/protocol";
import { advance, assess, freshMeter } from "../../daemon/src/meter.ts";
import {
  type PayPolicy,
  type PayState,
  billableUpperBound,
  coverage,
  initialPayState,
  isOverbilled,
  nextReceipt,
  parseNetstat,
  sinceBaseline,
} from "../src/usage.ts";

const MB = BYTES_PER_MB;
const PRICE = 1000n;
const policy: PayPolicy = { pricePerMB: PRICE, deposit: 200_000n, aheadBytes: MB / 2n, everyBytes: MB / 4n, creditBytes: MB };

test("a reused utun's old totals are not billed: counting starts at the first reading", () => {
  // Channel #2: the first reading after wg-quick up already showed ~16 MB from an earlier tunnel.
  const base = { ipkts: 11_000n, ibytes: 9_000_000n, opkts: 9_000n, obytes: 6_700_000n };
  const now = { ipkts: 11_010n, ibytes: 9_004_000n, opkts: 9_012n, obytes: 6_701_000n };
  assert.deepEqual(sinceBaseline(now, base), { ipkts: 10n, ibytes: 4000n, opkts: 12n, obytes: 1000n });
  assert.ok(billableUpperBound(sinceBaseline(base, base), 1) < 2000n, "the first receipt prepays 0.5 MB, not 16.78 MB");
});

test("the upper bound is never below WireGuard's real encrypted size", () => {
  const wgSize = (inner: number) => 32 + Math.ceil(inner / 16) * 16; // header + padded inner + tag
  for (let run = 0; run < 50; run++) {
    let ibytes = 0n, ipkts = 0n, exact = 0n;
    for (let i = 0; i < 2000; i++) {
      const inner = 20 + Math.floor(Math.random() * 1400);
      ibytes += BigInt(inner);
      ipkts++;
      exact += BigInt(wgSize(inner));
    }
    const bound = billableUpperBound({ ipkts, ibytes, opkts: 0n, obytes: 0n }, 0);
    assert.ok(bound >= exact, `bound ${bound} < exact ${exact}`);
    assert.ok(bound - exact <= 15n * ipkts + 2000n, "and at most the padding slack above it");
  }
});

test("the first receipt goes out at once and prepays 0.5 MB", () => {
  assert.deepEqual(nextReceipt(0n, initialPayState, policy), { kind: "pay", amount: costOfBytes(MB / 2n, PRICE) });
});

test("coverage never exceeds the node's bill + use since its report + credit + 0.5 MB", () => {
  // We think we used 20 MB; the node reported 5 MB when we had used 18 MB.
  const s: PayState = { signedAmount: 6000n, signedAtBytes: 18n * MB, nodeBilledBytes: 5n * MB, usedAtNodeReport: 18n * MB };
  assert.equal(coverage(20n * MB, s, policy), 5n * MB + 2n * MB + MB + MB / 2n);
  // When the node agrees with us, the local figure (use + 0.5 MB) is the smaller one.
  const agree: PayState = { ...s, nodeBilledBytes: 18n * MB };
  assert.equal(coverage(20n * MB, agree, policy), 20n * MB + MB / 2n);
});

test("one receipt per 0.25 MB of use", () => {
  const s: PayState = { ...initialPayState, signedAmount: 500n };
  assert.deepEqual(nextReceipt(MB / 4n - 1n, s, policy), { kind: "wait" });
  assert.equal(nextReceipt(MB / 4n, s, policy).kind, "pay");
});

test("the budget ends before a receipt for the whole deposit", () => {
  const depositBytes = bytesPaidFor(policy.deposit, PRICE); // 200 MB
  const s: PayState = { signedAmount: 199_000n, signedAtBytes: depositBytes - MB, nodeBilledBytes: depositBytes - MB, usedAtNodeReport: depositBytes - MB };
  assert.deepEqual(nextReceipt(depositBytes - MB / 2n - 1000n, s, policy), { kind: "pay", amount: 199_999n });
  assert.deepEqual(nextReceipt(depositBytes - MB / 2n, s, policy), { kind: "budget_end" });
});

/**
 * The client policy against the daemon's own meter (assess() from packages/daemon). Traffic runs at
 * `rate` per 100 ms; the node ticks every `tickMs`; receipts and their responses take `lagMs`. The client's
 * own count is the node's true count × `localFactor` (> 1: our upper bound runs high).
 */
function simulate({ rate = 125_000n, lagMs = 300, localFactor = 1.0, seconds = 120, tickMs = 2000, live = false, pay = policy }) {
  const terms = { pricePerMB: PRICE, creditBytes: MB, deposit: 10n ** 12n, graceMs: tickMs };
  const p = { ...pay, deposit: 10n ** 12n };
  let meter = freshMeter();
  let trueBytes = 0n;
  let state: PayState = initialPayState;
  let nodePaid = 0n;
  const inFlight: Array<{ atMs: number; amount: bigint; usedAtSign: bigint }> = [];
  for (let now = 100; now <= seconds * 1000; now += 100) {
    trueBytes += rate;
    const local = (trueBytes * BigInt(Math.round(localFactor * 1000))) / 1000n;
    const step = nextReceipt(local, state, p);
    if (step.kind === "pay" && !inFlight.some((r) => r.amount >= step.amount)) inFlight.push({ atMs: now + lagMs, amount: step.amount, usedAtSign: local });
    while (inFlight.length && inFlight[0]!.atMs <= now) {
      const r = inFlight.shift()!;
      if (r.amount > nodePaid) nodePaid = r.amount;
      // The response reports the node's bill as of its last tick, or (live) from counters read for
      // the response, which the daemon allows to be up to 250 ms old.
      const reported = live ? (trueBytes > 2n * rate ? trueBytes - 2n * rate : 0n) : meter.billedBytes;
      state = { signedAmount: nodePaid, signedAtBytes: r.usedAtSign, nodeBilledBytes: reported, usedAtNodeReport: local };
    }
    if (now % tickMs === 0) {
      meter = advance(meter, { rx: trueBytes, tx: 0n });
      const a = assess(meter, nodePaid, terms, now);
      meter = a.state;
      if (a.verdict.kind === "cut_off") return { cut: true, paidBytes: bytesPaidFor(nodePaid, PRICE), nodeBytes: trueBytes };
    }
  }
  return { cut: false, paidBytes: bytesPaidFor(nodePaid, PRICE), nodeBytes: trueBytes };
}

test("an honest client at the full 10 Mbit/s is never cut off by the daemon's meter", () => {
  for (const lagMs of [0, 300, 800]) {
    for (const localFactor of [1.0, 1.03]) {
      assert.equal(simulate({ lagMs, localFactor }).cut, false, `lag ${lagMs} ms, local ×${localFactor}`);
    }
  }
});

test("when our own count runs 20% high, we still pay only about what the node billed", () => {
  const { cut, paidBytes, nodeBytes } = simulate({ localFactor: 1.2 });
  assert.equal(cut, false);
  // Without the node cap this would be ~20% of 150 MB = 30 MB too much.
  assert.ok(paidBytes <= nodeBytes + MB + MB / 2n + 3n * MB, `paid for ${paidBytes}, node billed ${nodeBytes}`);
});

test("overbilling is flagged only beyond our own upper bound plus 64 KiB", () => {
  assert.equal(isOverbilled(10n * MB, 10n * MB), false);
  assert.equal(isOverbilled(10n * MB + 65_536n, 10n * MB), false);
  assert.equal(isOverbilled(10n * MB + 65_537n, 10n * MB), true);
});

test("parseNetstat reads the utun <Link#> row from macOS netstat -I -b -n", () => {
  const out = [
    "Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll",
    "utun6      1420  <Link#25>                         1234     0    5678901      987     0     123456     0",
    "utun6      1420  10.8.0.2/32   10.8.0.2            1234     -    5678901      987     -     123456     -",
  ].join("\n");
  assert.deepEqual(parseNetstat(out, "utun6"), { ipkts: 1234n, ibytes: 5678901n, opkts: 987n, obytes: 123456n });
  assert.throws(() => parseNetstat(out, "utun7"), /no counters/);
});

test("receipt spacing and prepayment scale with the node's per-peer rate", async () => {
  const { policyFor } = await import("../src/usage.ts");
  const slow = policyFor(1_250_000n, PRICE, 200_000n, MB); // 10 Mbit/s: the DAEMON.md values
  assert.equal(slow.everyBytes, MB / 4n);
  assert.equal(slow.aheadBytes, MB / 2n);
  const fast = policyFor(6_250_000n, PRICE, 200_000n, MB); // 50 Mbit/s
  assert.equal(fast.everyBytes, 520_833n);
  assert.equal(fast.aheadBytes, 2_000_000n);
});

test("50 Mbit/s, 1 s meter, live billing: an honest client is never cut off, and pays about what the node saw", async () => {
  const { policyFor } = await import("../src/usage.ts");
  const fast = { rate: 625_000n, tickMs: 1000, live: true, pay: policyFor(6_250_000n, PRICE, 10n ** 12n, MB) };
  for (const lagMs of [0, 100, 200, 300]) {
    for (const localFactor of [1.0, 1.03]) {
      assert.equal(simulate({ ...fast, lagMs, localFactor }).cut, false, `lag ${lagMs} ms, local ×${localFactor}`);
    }
  }
  const { cut, paidBytes, nodeBytes } = simulate({ ...fast, localFactor: 1.2 });
  assert.equal(cut, false);
  assert.ok(paidBytes <= nodeBytes + MB + 2n * MB + 3n * MB, `paid for ${paidBytes}, node billed ${nodeBytes}`);
});

test("50 Mbit/s without live billing: a tick-old bill gets an honest client cut off (why the daemon reports live)", async () => {
  const { policyFor } = await import("../src/usage.ts");
  const stale = { rate: 625_000n, tickMs: 1000, live: false, pay: policyFor(6_250_000n, PRICE, 10n ** 12n, MB), lagMs: 300 };
  assert.equal(simulate(stale).cut, true);
});
