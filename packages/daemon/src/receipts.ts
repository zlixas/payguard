import { type Address } from "viem";
import { type ErrorCode, type ReceiptRequest, type VaultContext, isReceiptSignedBy } from "@payguard/protocol";

/** What the daemon knows about a channel from its ChannelOpened event. */
export type ChannelTerms = { id: bigint; signer: Address; deposit: bigint };

export type ReceiptCheck =
  | { kind: "accept" }
  | { kind: "duplicate" }
  | { kind: "reject"; error: ErrorCode; message: string };

/**
 * Validates a receipt against everything close() will check, plus monotonicity.
 * `current` is the amount of the latest stored receipt (0n when there is none).
 * Nothing is written here: the caller stores an accepted receipt before acknowledging it.
 */
export async function checkReceipt(
  ctx: VaultContext,
  channel: ChannelTerms,
  current: bigint,
  receipt: ReceiptRequest,
): Promise<ReceiptCheck> {
  if (receipt.channelId !== channel.id) {
    return reject("wrong_channel", `this tunnel belongs to channel ${channel.id}`);
  }
  if (receipt.cumulativeAmount > channel.deposit) {
    return reject("receipt_exceeds_deposit", `deposit is ${channel.deposit}`);
  }
  const message = { channelId: receipt.channelId, cumulativeAmount: receipt.cumulativeAmount };
  if (!(await isReceiptSignedBy(ctx, message, receipt.signature, channel.signer))) {
    return reject("bad_signature", "not a contract-valid signature by the channel's signer");
  }
  if (receipt.cumulativeAmount < current) {
    return reject("receipt_not_monotonic", `already holding a receipt for ${current}`);
  }
  if (receipt.cumulativeAmount === current) return { kind: "duplicate" };
  return { kind: "accept" };
}

function reject(error: ErrorCode, message: string): ReceiptCheck {
  return { kind: "reject", error, message };
}
