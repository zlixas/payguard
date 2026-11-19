// Admission, binding and settlement-timing rules. Pure functions; the HTTP and scheduler layers call them.
import { type Hex } from "viem";
import { type ErrorCode } from "@payguard/protocol";

export type Timing = {
  /** Stop serving and close this long before expiry (DESIGN.md: 15 minutes). */
  closeMarginSec: number;
  /** Refuse new sessions that could not run at least this long before the close margin. */
  minSessionSec: number;
  /** Accept a session signature only if its issuedAt is this close to the server clock. */
  clockToleranceSec: number;
};

export function isFresh(issuedAtSec: number, nowSec: number, timing: Timing): boolean {
  return Math.abs(nowSec - issuedAtSec) <= timing.clockToleranceSec;
}

export function canAdmit(expirySec: number, nowSec: number, timing: Timing): boolean {
  return expirySec - nowSec >= timing.closeMarginSec + timing.minSessionSec;
}

export function closeDue(expirySec: number, nowSec: number, timing: Timing): boolean {
  return nowSec >= expirySec - timing.closeMarginSec;
}

export type SessionState = "active" | "cut_off" | "ended";
export type Binding = { channelId: bigint; wgKey: Hex; state: SessionState };

export type BindingDecision =
  | { kind: "new" }
  | { kind: "reconnect"; wasCutOff: boolean }
  | { kind: "reject"; error: ErrorCode };

/**
 * One WireGuard key per channel, bound on first connection (DESIGN.md). `ofChannel` is the channel's
 * session, if any; `ofKey` is the live (not ended) session using this WireGuard key, if any.
 */
export function decideBinding(
  channelId: bigint,
  wgKey: Hex,
  ofChannel: Binding | undefined,
  ofKey: Binding | undefined,
): BindingDecision {
  if (ofKey && ofKey.channelId !== channelId) return { kind: "reject", error: "key_bound_elsewhere" };
  if (!ofChannel) return { kind: "new" };
  if (ofChannel.wgKey.toLowerCase() !== wgKey.toLowerCase()) {
    return { kind: "reject", error: "channel_bound_to_other_key" };
  }
  if (ofChannel.state === "ended") return { kind: "reject", error: "channel_closing" };
  return { kind: "reconnect", wasCutOff: ofChannel.state === "cut_off" };
}

// 10.8.0.0/16: 10.8.0.1 is the server, clients get 10.8.0.2 – 10.8.255.254.
const POOL_FIRST = 2;
const POOL_LAST = 256 * 256 - 2;

/** The lowest free client address, or null when the pool is full. */
export function allocateTunnelIp(used: ReadonlySet<string>): string | null {
  for (let n = POOL_FIRST; n <= POOL_LAST; n++) {
    const ip = `10.8.${n >> 8}.${n & 0xff}`;
    if (!used.has(ip)) return ip;
  }
  return null;
}
