// Pays the node as the tunnel's counters grow. The same loop serves the proxy and the full tunnel.
import { type LocalAccount } from "viem";
import { type VaultContext, signReceipt } from "@payguard/protocol";
import { sendReceipt } from "./node-api.ts";
import { mb, redraw, statusLine } from "./terminal.ts";
import { type Tunnel } from "./tunnel.ts";
import { type PayPolicy, type PayState, initialPayState, isOverbilled, nextReceipt } from "./usage.ts";

export type LiveStatus = {
  /** Signed receipts the node accepted so far: the off-chain payments. */
  receipts: number;
  usedBytes: bigint;
  nodeBilledBytes: bigint;
  paid: bigint;
  budget: bigint;
  pricePerMB: bigint;
  elapsedSec: number;
};

export type PayLoopInput = {
  tunnel: Tunnel;
  session: LocalAccount;
  ctx: VaultContext;
  channelId: bigint;
  receiptUrl: string;
  policy: PayPolicy;
};

export type PayLoopHooks = {
  /** Polled every tick: a reason to stop (for example, the child process exited), or undefined. */
  stopReason?: () => string | undefined;
  /** Called every tick with the live numbers (payguard run serves them to the child). */
  onStatus?: (s: LiveStatus) => void;
  /** Called once, after the first receipt was accepted and the exit check passed. */
  onReady?: () => void;
  /** Redraw the one-line status in place (off when a child process writes to the same terminal). */
  render?: boolean;
};

export type PayLoopResult = { reason: string; budgetUsed: boolean; signed: bigint; receipts: number; usedBytes: bigint; nodeBilledBytes: bigint };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs until the budget is used, the user presses Ctrl+C, a hook says stop, or something is wrong. */
export async function payLoop(p: PayLoopInput, hooks: PayLoopHooks = {}): Promise<PayLoopResult> {
  let state: PayState = initialPayState;
  let failures = 0;
  let receipts = 0;
  let note = "";
  let printedNote = "";
  let reason: string | undefined;
  let budgetUsed = false;
  let exitChecked = false;

  const onSigint = () => {
    if (reason) {
      console.log("\nforcing: removing the tunnel");
      void p.tunnel.down().finally(() => process.exit(130));
    }
    reason = "Ctrl+C";
  };
  process.on("SIGINT", onSigint);
  const t0 = Date.now();
  const elapsed = () => Math.floor((Date.now() - t0) / 1000);
  try {
    while (!reason) {
      const usedBytes = await p.tunnel.used();
      const step = nextReceipt(usedBytes, state, p.policy);
      if (step.kind === "budget_end") {
        reason = "budget used";
        budgetUsed = true;
        break;
      }
      if (step.kind === "pay") {
        try {
          const signature = await signReceipt(p.session, p.ctx, { channelId: p.channelId, cumulativeAmount: step.amount });
          const r = await sendReceipt(p.receiptUrl, p.channelId, step.amount, signature, p.tunnel.dispatcher);
          const now = await p.tunnel.used();
          state = { signedAmount: r.acceptedAmount, signedAtBytes: usedBytes, nodeBilledBytes: r.billedBytes, usedAtNodeReport: now };
          receipts++;
          failures = 0;
          note = "";
          if (isOverbilled(r.billedBytes, now)) reason = `the node billed ${mb(r.billedBytes)}, more than the ${mb(now)} we can have used`;
        } catch (err) {
          failures++;
          note = `receipt failed ×${failures}: ${err instanceof Error ? err.message : String(err)}`;
          if (failures >= 5) reason = "the node stopped answering";
        }
      }
      if (!exitChecked && state.signedAmount > 0n) {
        exitChecked = true;
        const x = await p.tunnel.exitCheck();
        console.log(hooks.render === false ? `[payguard] ${x.line}` : `\n${x.line}`);
        if (x.problem) reason = x.problem;
        else hooks.onReady?.();
      }
      reason ??= hooks.stopReason?.();
      const live = { receipts, usedBytes, nodeBilledBytes: state.nodeBilledBytes, paid: state.signedAmount, budget: p.policy.deposit, pricePerMB: p.policy.pricePerMB, elapsedSec: elapsed() };
      hooks.onStatus?.(live);
      if (hooks.render !== false) redraw(statusLine({ ...live, note }));
      else if (note && note !== printedNote) console.log(`[payguard] ${note}`);
      printedNote = note;
      if (!reason) await sleep(250);
    }
  } finally {
    process.off("SIGINT", onSigint);
  }
  const usedBytes = await p.tunnel.used().catch(() => state.usedAtNodeReport);
  return { reason: reason!, budgetUsed, signed: state.signedAmount, receipts, usedBytes, nodeBilledBytes: state.nodeBilledBytes };
}
