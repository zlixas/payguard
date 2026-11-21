// How much to pay, and when. Pure functions; the connect loop feeds them counters.
import { BYTES_PER_MB, costOfBytes } from "@payguard/protocol";

const MB = BYTES_PER_MB;

/** One `netstat -I utunN -b` reading: the tunnel's inner (unencrypted) traffic. */
export type IfCounters = { ipkts: bigint; ibytes: bigint; opkts: bigint; obytes: bigint };

/**
 * Counters since `base`. macOS reuses utun interfaces and does not always reset their counters, so
 * a new tunnel can start with another VPN's totals; the first reading after `wg-quick up` is zero.
 */
export function sinceBaseline(now: IfCounters, base: IfCounters): IfCounters {
  const d = (a: bigint, b: bigint) => (a >= b ? a - b : a);
  return { ipkts: d(now.ipkts, base.ipkts), ibytes: d(now.ibytes, base.ibytes), opkts: d(now.opkts, base.opkts), obytes: d(now.obytes, base.obytes) };
}

/**
 * The node bills WireGuard's encrypted bytes, which macOS does not expose without root. Each data
 * packet costs its inner size + 16 (header) + 16 (auth tag) + up to 15 bytes of padding to a multiple
 * of 16. Handshakes (148 + 92 bytes) happen every 2 minutes and keepalives (32 bytes) every 25 s.
 * This returns an upper bound, so the client never falls behind what the node counts.
 */
export const WG_MAX_OVERHEAD_PER_PACKET = 47n;

export function billableUpperBound(c: IfCounters, elapsedSec: number): bigint {
  const handshakes = BigInt(Math.floor(elapsedSec / 120) + 1) * (148n + 92n);
  const keepalives = BigInt(Math.floor(elapsedSec / 25) + 1) * 32n * 2n;
  return c.ibytes + c.obytes + (c.ipkts + c.opkts) * WG_MAX_OVERHEAD_PER_PACKET + handshakes + keepalives;
}

export type PayPolicy = {
  pricePerMB: bigint;
  deposit: bigint;
  /** Stay this far paid ahead of use (DAEMON.md: 0.5 MB). */
  aheadBytes: bigint;
  /** Sign a new receipt after this much more use (DAEMON.md: 0.25 MB). */
  everyBytes: bigint;
  /** The node's credit, from /v1/info. */
  creditBytes: bigint;
};

/** Nodes that do not advertise a rate police at 10 Mbit/s. */
export const DEFAULT_PEER_RATE = 1_250_000n;

/**
 * Receipt spacing and prepayment scaled to the node's per-peer rate, so that a receipt in flight
 * never lets an honest client fall behind the node's meter. At 10 Mbit/s: every 0.25 MB, 0.5 MB
 * ahead (DAEMON.md). At 50 Mbit/s: about every 0.52 MB, 2 MB ahead.
 */
export function policyFor(rateBytesPerSec: bigint, pricePerMB: bigint, deposit: bigint, creditBytes: bigint): PayPolicy {
  const max = (a: bigint, b: bigint) => (a > b ? a : b);
  return {
    pricePerMB,
    deposit,
    creditBytes,
    everyBytes: max(MB / 4n, rateBytesPerSec / 12n),
    aheadBytes: max(MB / 2n, (rateBytesPerSec * 32n) / 100n),
  };
}

export type PayState = {
  /** The latest receipt the node accepted. */
  signedAmount: bigint;
  /** Our own count when we signed it. */
  signedAtBytes: bigint;
  /** What the node said it had billed, in its latest receipt response. */
  nodeBilledBytes: bigint;
  /** Our own count when that response arrived. */
  usedAtNodeReport: bigint;
};

export const initialPayState: PayState = { signedAmount: 0n, signedAtBytes: 0n, nodeBilledBytes: 0n, usedAtNodeReport: 0n };

export type Step = { kind: "pay"; amount: bigint } | { kind: "wait" } | { kind: "budget_end" };

/**
 * What a receipt should cover: our use + `aheadBytes`, but never more than the node's own bill plus
 * what we have used since it reported it, plus its credit and `aheadBytes`. The node's figure lags by
 * up to one metering interval, which the "used since" term covers, so an honest client is not cut
 * off; and a client whose own count runs high (or starts high) still pays only about what the node saw.
 */
export function coverage(usedBytes: bigint, s: PayState, p: PayPolicy): bigint {
  const local = usedBytes + p.aheadBytes;
  const sinceReport = usedBytes > s.usedAtNodeReport ? usedBytes - s.usedAtNodeReport : 0n;
  const nodeCap = s.nodeBilledBytes + sinceReport + p.creditBytes + p.aheadBytes;
  return local < nodeCap ? local : nodeCap;
}

/**
 * The first receipt goes out at once; after that, one every `everyBytes` of our own use.
 * The budget ends when staying ahead would need a receipt for the whole deposit (which makes the
 * node close at once); what was not used comes back on close.
 */
export function nextReceipt(usedBytes: bigint, s: PayState, p: PayPolicy): Step {
  if (costOfBytes(usedBytes + p.aheadBytes, p.pricePerMB) >= p.deposit) return { kind: "budget_end" };
  const want = costOfBytes(coverage(usedBytes, s, p), p.pricePerMB);
  if (want >= p.deposit) return { kind: "budget_end" };
  const due = s.signedAmount === 0n || usedBytes - s.signedAtBytes >= p.everyBytes;
  return due && want > s.signedAmount ? { kind: "pay", amount: want } : { kind: "wait" };
}

/**
 * Bytes the node may report beyond our own upper bound before we call it overbilling. The bound is
 * measured after the node's answer arrives, so honest reports are always below it; the slack only
 * covers counter-reading jitter.
 */
export const OVERBILL_TOLERANCE_BYTES = 64n * 1024n;

export function isOverbilled(nodeBilledBytes: bigint, ourUpperBoundNow: bigint): boolean {
  return nodeBilledBytes > ourUpperBoundNow + OVERBILL_TOLERANCE_BYTES;
}

/** Parses `netstat -I <utun> -b -n` (macOS). Counts are the last 7 columns of the <Link#> row. */
export function parseNetstat(stdout: string, iface: string): IfCounters {
  for (const line of stdout.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== iface || !cols[2]?.startsWith("<Link#")) continue;
    const [ipkts, , ibytes, opkts, , obytes] = cols.slice(-7);
    const nums = [ipkts, ibytes, opkts, obytes];
    if (nums.some((n) => n === undefined || !/^\d+$/.test(n))) break;
    return { ipkts: BigInt(ipkts!), ibytes: BigInt(ibytes!), opkts: BigInt(opkts!), obytes: BigInt(obytes!) };
  }
  throw new Error(`no counters for ${iface} in netstat output`);
}
