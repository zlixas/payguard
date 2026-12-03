// One panel row per agent, and how a report from that agent changes it. Pure, so it is tested
// without Docker.
import { type AgentSpec } from "../common.ts";

export type Status =
  | "waiting"
  | "opening"
  | "open"
  | "active"
  | "budget used"
  | "stopped paying"
  | "CUT OFF"
  | "leaving"
  | "settled"
  | "error";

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
  chainState?: "closed" | "refunded";
  usedBytes: string;
  nodeBilledBytes: string;
  paid: string;
  settledPaid?: string;
  settledRefund?: string;
  refused: Array<{ code: string; attempt: string }>;
  alerts: string[];
  note?: string;
  updatedAt: number;
};

export function newRow(a: AgentSpec): AgentRow {
  return { id: a.id, name: a.name, role: a.role, budget: a.budget, status: "waiting", usedBytes: "0", nodeBilledBytes: "0", paid: "0", refused: [], alerts: [], updatedAt: 0 };
}

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "bigint" ? String(v) : undefined);

/** Applies one report. Terminal states (cut off, settled) are not overwritten by late status ticks. */
export function applyReport(row: AgentRow, e: Record<string, unknown>): void {
  row.updatedAt = Date.now();
  const terminal = row.status === "CUT OFF" || row.status === "settled";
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
      if (row.refused.length > 20) row.refused.shift();
      break;
    case "stopped_paying":
      if (!terminal) row.status = "stopped paying";
      row.paid = str(e.signed) ?? row.paid;
      break;
    case "cut_off":
      row.status = "CUT OFF";
      row.usedBytes = str(e.usedBytes) ?? row.usedBytes;
      row.paid = str(e.paid) ?? row.paid;
      row.note = str(e.note);
      break;
    case "budget_used":
      row.status = "budget used";
      row.paid = str(e.signed) ?? row.paid;
      row.note = "budget used: payguard sent SIGTERM to the agent";
      break;
    case "stopped":
      if (!terminal && row.status !== "budget used") row.status = "leaving";
      row.paid = str(e.signed) ?? row.paid;
      break;
    case "settled":
      row.status = row.status === "CUT OFF" ? "CUT OFF" : "settled";
      row.closeTx = str(e.closeTx) ?? row.closeTx;
      row.settledPaid = str(e.paidToProvider);
      row.settledRefund = str(e.refundedToUser);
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
