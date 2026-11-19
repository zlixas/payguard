import assert from "node:assert/strict";
import { test } from "node:test";
import { BYTES_PER_MB, bytesPaidFor, costOfBytes } from "@payguard/protocol";
import { type PayPolicy, type PayState, billableUpperBound, isOverbilled, nextReceipt, parseNetstat } from "../src/usage.ts";

const MB = BYTES_PER_MB;
const policy: PayPolicy = { pricePerMB: 1000n, deposit: 200_000n, aheadBytes: MB / 2n, everyBytes: MB / 4n };

test("the upper bound is never below WireGuard's real encrypted size", () => {
  // A data packet on the wire: 16-byte header + inner padded to 16 + 16-byte tag.
  const wgSize = (inner: number) => 32 + Math.ceil(inner / 16) * 16;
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
  assert.deepEqual(nextReceipt(0n, { signedAmount: 0n, signedAtBytes: 0n }, policy), { kind: "pay", amount: costOfBytes(MB / 2n, 1000n) });
});

test("then one receipt per 0.25 MB, each covering use + 0.5 MB", () => {
  const s: PayState = { signedAmount: 500n, signedAtBytes: 0n };
  assert.deepEqual(nextReceipt(MB / 4n - 1n, s, policy), { kind: "wait" });
  assert.deepEqual(nextReceipt(MB / 4n, s, policy), { kind: "pay", amount: costOfBytes(MB / 4n + MB / 2n, 1000n) });
});

test("the budget ends before the client would have to sign more than the deposit", () => {
  const depositBytes = bytesPaidFor(policy.deposit, 1000n); // 200 MB
  const s: PayState = { signedAmount: 199_000n, signedAtBytes: depositBytes - MB };
  assert.deepEqual(nextReceipt(depositBytes - MB / 2n - 1000n, s, policy), { kind: "pay", amount: 199_999n });
  assert.deepEqual(nextReceipt(depositBytes - MB / 2n, s, policy), { kind: "budget_end" }, "never a receipt for the whole deposit");
});

test("a simulated session never signs the whole deposit, and pays for everything it used", () => {
  let s: PayState = { signedAmount: 0n, signedAtBytes: 0n };
  let used = 0n;
  for (;;) {
    const step = nextReceipt(used, s, policy);
    if (step.kind === "budget_end") break;
    if (step.kind === "pay") s = { signedAmount: step.amount, signedAtBytes: used };
    assert.ok(s.signedAmount < policy.deposit);
    assert.ok(bytesPaidFor(s.signedAmount, 1000n) >= used, "always paid ahead of use");
    used += 125_000n; // 0.1 s at 10 Mbit/s
  }
  assert.ok(used >= bytesPaidFor(policy.deposit, 1000n) - MB, "most of the budget was usable");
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
