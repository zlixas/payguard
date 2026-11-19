import { bytesPaidFor, costOfBytes } from "@payguard/protocol";

/** One peer's line from `wg show wg0 transfer`. WireGuard counts from when the peer was added. */
export type Counters = { rx: bigint; tx: bigint };

/** What the daemon keeps per session between readings. */
export type MeterState = {
  /** The previous raw reading, to compute the next delta. */
  last: Counters;
  /** Everything billed so far, both directions. Never decreases. */
  billedBytes: bigint;
  /** When the peer first went over its allowance, or null while it is within it. */
  graceStartedAtMs: number | null;
};

export function freshMeter(): MeterState {
  return { last: { rx: 0n, tx: 0n }, billedBytes: 0n, graceStartedAtMs: null };
}

/**
 * Adds the traffic since the previous reading. A counter lower than before means WireGuard restarted
 * it (interface restart, peer re-added), so its whole new value is traffic since then.
 */
export function advance(state: MeterState, reading: Counters): MeterState {
  const delta = (now: bigint, last: bigint) => (now >= last ? now - last : now);
  return {
    ...state,
    last: reading,
    billedBytes: state.billedBytes + delta(reading.rx, state.last.rx) + delta(reading.tx, state.last.tx),
  };
}

/** Call after the daemon itself (re-)adds the peer: WireGuard's counters start again from zero. */
export function rebaseline(state: MeterState): MeterState {
  return { ...state, last: { rx: 0n, tx: 0n } };
}

export type CreditTerms = {
  pricePerMB: bigint;
  /** Bytes a peer may use beyond what its latest receipt pays for. */
  creditBytes: bigint;
  deposit: bigint;
  /** How long a peer over its allowance has to send a receipt before it is cut off. */
  graceMs: number;
};

export type Verdict =
  | { kind: "ok" }
  | { kind: "grace" }
  | { kind: "cut_off"; reason: "unpaid" | "deposit_exhausted" };

/** Bytes the peer may have used in total: paid + credit, but never more than the deposit can pay for. */
export function allowanceBytes(paidAmount: bigint, terms: CreditTerms): bigint {
  const paid = bytesPaidFor(paidAmount, terms.pricePerMB);
  const depositBytes = bytesPaidFor(terms.deposit, terms.pricePerMB);
  return paid + terms.creditBytes < depositBytes ? paid + terms.creditBytes : depositBytes;
}

/** Decides whether a peer may keep its tunnel, given what it has used and what it has paid. */
export function assess(
  state: MeterState,
  paidAmount: bigint,
  terms: CreditTerms,
  nowMs: number,
): { verdict: Verdict; state: MeterState } {
  const allowance = allowanceBytes(paidAmount, terms);
  if (state.billedBytes <= allowance) {
    return { verdict: { kind: "ok" }, state: { ...state, graceStartedAtMs: null } };
  }
  // Over a deposit-capped allowance, no receipt can ever pay for the excess.
  if (allowance === bytesPaidFor(terms.deposit, terms.pricePerMB)) {
    return { verdict: { kind: "cut_off", reason: "deposit_exhausted" }, state };
  }
  if (state.graceStartedAtMs === null) {
    return { verdict: { kind: "grace" }, state: { ...state, graceStartedAtMs: nowMs } };
  }
  if (nowMs - state.graceStartedAtMs >= terms.graceMs) {
    return { verdict: { kind: "cut_off", reason: "unpaid" }, state };
  }
  return { verdict: { kind: "grace" }, state };
}

/** The numbers a receipt response reports back to the client. */
export function account(state: MeterState, paidAmount: bigint, terms: CreditTerms) {
  const allowance = allowanceBytes(paidAmount, terms);
  const owed = costOfBytes(state.billedBytes, terms.pricePerMB);
  return {
    billedBytes: state.billedBytes,
    owedAmount: owed < terms.deposit ? owed : terms.deposit,
    creditLeftBytes: allowance > state.billedBytes ? allowance - state.billedBytes : 0n,
  };
}
