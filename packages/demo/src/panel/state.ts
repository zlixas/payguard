// One panel row per agent, and how a report from that agent changes it. Pure, so it is tested
// without Docker. What the chain says about the row's channel lives in `chain` and is filled by the
// panel server's chain watcher, never by an agent.
import { type AgentSpec } from "../common.ts";

export type Status =
  | "waiting"
  | "opening"
  | "open"
  | "active"
  | "budget used"
  | "stopping"
  | "stopped paying"
  | "CUT OFF"
  | "leaving"
  | "settled"
  | "error";

export type ChainFacts = {
  deposit?: string;
  openedAt?: number;
  closedAt?: number;
  openGas?: string;
  closeGas?: string;
  paidToProvider?: string;
  refundedToUser?: string;
  state?: "closed" | "refunded";
};

export type AgentRow = {
  id: string;
  name: string;
  role: AgentSpec["role"];
  budget: string;
  status: Status;
  address?: string;
  channelId?: string;
  openTx?: string;
  closeTx?: string;
  usedBytes: string;
  nodeBilledBytes: string;
  paid: string;
  /** Signed receipts the node accepted: off-chain payments. */
  receipts: number;
  /** What the agent itself said it signed last, to check against the chain. */
  reportedSigned?: string;
  stopRequested: boolean;
  closeReason?: "budget used" | "stopped by owner" | "goodbye" | "cut off";
  refused: Array<{ code: string; attempt: string }>;
  alerts: string[];
  note?: string;
  chain: ChainFacts;
  updatedAt: number;
};

export function newRow(a: AgentSpec): AgentRow {
  return {
    id: a.id,
    name: a.name,
    role: a.role,
    budget: a.budget,
    status: "waiting",
    usedBytes: "0",
    nodeBilledBytes: "0",
    paid: "0",
    receipts: 0,
    stopRequested: false,
    refused: [],
    alerts: [],
    chain: {},
    updatedAt: 0,
  };
}

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "bigint" ? String(v) : undefined);
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);

/** Applies one report. Terminal states (cut off, settled) are not overwritten by late status ticks. */
export function applyReport(row: AgentRow, e: Record<string, unknown>): void {
  row.updatedAt = Date.now();
  const terminal = row.status === "CUT OFF" || row.status === "settled";
  if (num(e.receipts) !== undefined) row.receipts = Math.max(row.receipts, num(e.receipts)!);
  switch (e.type) {
    case "hello":
      break;
    case "opening":
      row.status = "opening";
      row.address = str(e.user);
      break;
    case "opened":
      row.status = "open";
      row.channelId = str(e.channelId) ?? row.channelId;
      row.openTx = str(e.openTx) ?? row.openTx;
      row.address = str(e.user) ?? row.address;
      break;
    case "tunnel":
    case "ready":
      if (!terminal) row.status = "active";
      break;
    case "status":
      row.usedBytes = str(e.usedBytes) ?? row.usedBytes;
      row.nodeBilledBytes = str(e.nodeBilledBytes) ?? row.nodeBilledBytes;
      row.paid = str(e.paid) ?? row.paid;
      if (row.status === "open") row.status = "active";
      break;
    case "refused":
      row.refused.push({ code: str(e.code) ?? "?", attempt: str(e.attempt) ?? "" });
      if (row.refused.length > 50) row.refused.shift();
      break;
    case "stop_requested":
      row.stopRequested = true;
      if (!terminal) row.status = "stopping";
      break;
    case "stopped_paying":
      if (!terminal) row.status = "stopped paying";
      row.paid = str(e.signed) ?? row.paid;
      row.reportedSigned = str(e.signed) ?? row.reportedSigned;
      break;
    case "cut_off":
      row.status = "CUT OFF";
      row.closeReason = "cut off";
      row.usedBytes = str(e.usedBytes) ?? row.usedBytes;
      row.paid = str(e.paid) ?? row.paid;
      row.reportedSigned = str(e.paid) ?? row.reportedSigned;
      row.note = str(e.note);
      break;
    case "budget_used":
      row.status = "budget used";
      row.closeReason = "budget used";
      row.paid = str(e.signed) ?? row.paid;
      row.note = "budget used: payguard sent SIGTERM to the agent";
      break;
    case "stopped":
      if (!terminal && row.status !== "budget used") row.status = "leaving";
      row.usedBytes = str(e.usedBytes) ?? row.usedBytes;
      row.nodeBilledBytes = str(e.nodeBilledBytes) ?? row.nodeBilledBytes;
      row.paid = str(e.signed) ?? row.paid;
      row.reportedSigned = str(e.signed) ?? row.reportedSigned;
      row.closeReason ??= row.stopRequested ? "stopped by owner" : row.status === "budget used" ? "budget used" : "goodbye";
      break;
    case "settled":
      row.status = row.status === "CUT OFF" ? "CUT OFF" : "settled";
      row.closeTx = str(e.closeTx) ?? row.closeTx;
      break;
    case "alert":
      row.alerts.push(str(e.message) ?? "alert");
      break;
    case "error":
      if (!terminal) row.status = "error";
      row.note = str(e.message);
      break;
  }
}

/**
 * The panel's browser endpoints answer only to a loopback Host header. A page on another site that
 * rebinds its own name to 127.0.0.1 (DNS rebinding) still sends its own name as Host, so it is refused.
 */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}

/** Plain-English labels for the node's error codes, for the panel and the receipts. */
export const PLAIN: Record<string, string> = {
  bad_signature: "Forged payment rejected",
  debt_unpaid: "Reconnect refused: unpaid debt",
  channel_bound_to_other_key: "Second device key rejected",
  key_bound_elsewhere: "Device key already in use",
  wrong_channel: "Payment for another channel rejected",
  receipt_not_monotonic: "Old payment replayed: rejected",
  receipt_exceeds_deposit: "Payment above the deposit rejected",
  unknown_channel: "Channel is closed",
  stale_session: "Old handshake replayed: rejected",
};

/** Checks an agent's own numbers against the channel's ChannelClosed event. */
export function verify(row: AgentRow): { ok: boolean; problems: string[] } {
  const c = row.chain;
  const problems: string[] = [];
  if (c.paidToProvider === undefined) return { ok: false, problems: ["not closed on chain yet"] };
  const budget = BigInt(Math.round(Number(row.budget) * 1e6));
  if (c.deposit !== undefined && BigInt(c.deposit) !== budget) problems.push(`deposit on chain ${c.deposit} ≠ budget ${budget}`);
  if (row.reportedSigned !== undefined && BigInt(row.reportedSigned) !== BigInt(c.paidToProvider)) {
    problems.push(`agent signed ${row.reportedSigned}, chain paid ${c.paidToProvider}`);
  }
  if (c.deposit !== undefined && c.refundedToUser !== undefined && BigInt(c.paidToProvider) + BigInt(c.refundedToUser) !== BigInt(c.deposit)) {
    problems.push("paid + refunded ≠ deposit");
  }
  return { ok: problems.length === 0, problems };
}
