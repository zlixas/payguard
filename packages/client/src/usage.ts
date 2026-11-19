// How much to pay, and when. Pure functions; the connect loop feeds them counters.
import { costOfBytes } from "@payguard/protocol";

/** One `netstat -I utunN -b` reading: the tunnel's inner (unencrypted) traffic. */
export type IfCounters = { ipkts: bigint; ibytes: bigint; opkts: bigint; obytes: bigint };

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
};

/** The latest receipt the client signed, and how much it had used when it signed it. */
export type PayState = { signedAmount: bigint; signedAtBytes: bigint };

export type Step = { kind: "pay"; amount: bigint } | { kind: "wait" } | { kind: "budget_end" };

/**
 * The first receipt goes out at once and prepays `aheadBytes`; after that, one every `everyBytes`.
 * When staying ahead would cost more than the deposit, the budget is used up: the client stops
 * rather than signing the whole deposit, and what it has not used comes back on close.
 */
export function nextReceipt(usedBytes: bigint, s: PayState, p: PayPolicy): Step {
  const want = costOfBytes(usedBytes + p.aheadBytes, p.pricePerMB);
  // A receipt for the whole deposit makes the node close at once, so stop just before it.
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
