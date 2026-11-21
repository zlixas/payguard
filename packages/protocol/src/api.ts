// Wire format of the daemon's HTTP API. Unsigned integers travel as decimal strings, because JSON
// numbers lose precision above 2^53. Parsing turns them into bigints. Daemon replies are built from
// the z.input<> types (strings), and the client parses them with the same schemas.
import { type Address, type Hex, getAddress, isAddress } from "viem";
import { z } from "zod";
import { isWgKey } from "./wireguard.ts";

const MAX_UINT256 = 2n ** 256n - 1n;

export const uintString = z
  .string()
  .max(78)
  .regex(/^(0|[1-9][0-9]*)$/, "expected an unsigned decimal integer")
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_UINT256, "exceeds uint256");

export const address = z
  .string()
  .refine((v) => isAddress(v, { strict: false }), "invalid address")
  .transform((v): Address => getAddress(v));

/** 65 bytes. The shape rules close() applies (low s, v = 27/28) are checked by assertContractSignature. */
export const signature65 = z
  .string()
  .regex(/^0x[0-9a-fA-F]{130}$/, "expected a 65-byte hex signature")
  .transform((v) => v as Hex);

export const wgPublicKey = z.string().refine(isWgKey, "invalid WireGuard public key");

export const errorCode = z.enum([
  "bad_request",
  "rate_limited",
  "capacity",
  "stale_session", // issuedAt too far from the server clock
  "bad_signature", // malformed, or not signed by the channel's signer
  "unknown_channel",
  "not_our_channel", // the channel's provider is another address
  "channel_closing", // not enough time left before expiry
  "channel_bound_to_other_key",
  "key_bound_elsewhere",
  "debt_unpaid", // reconnect after a cut-off without a receipt that covers the debt
  "receipt_not_monotonic",
  "receipt_exceeds_deposit",
  "wrong_channel", // receipt for a channel other than the tunnel's own
  "internal",
]);

export const errorResponse = z.object({ error: errorCode, message: z.string() });

// ---------------------------------------------------------------- GET /v1/info

export const infoResponse = z.object({
  chainId: z.int().positive(),
  vault: address,
  provider: address,
  token: z.object({ address, symbol: z.string(), decimals: z.int().nonnegative() }),
  pricePerMB: uintString,
  billing: z.object({
    bytesPerMB: uintString,
    directions: z.literal("rx+tx"),
    counted: z.string(),
    creditBytes: uintString,
    meterIntervalSec: z.int().positive(),
    /** Per-peer rate limit. Optional: nodes before this field existed police at 10 Mbit/s. */
    peerRateBytesPerSec: uintString.optional(),
  }),
  minRemainingSec: z.int().nonnegative(),
  closeMarginSec: z.int().nonnegative(),
});

// ---------------------------------------------------------------- POST /v1/receipt (inside the tunnel)

export const receiptRequest = z.strictObject({
  channelId: uintString,
  cumulativeAmount: uintString,
  signature: signature65,
});

export const receiptResponse = z.object({
  acceptedAmount: uintString,
  billedBytes: uintString,
  owedAmount: uintString,
  creditLeftBytes: uintString,
});

// ---------------------------------------------------------------- POST /v1/session (public, HTTPS)

export const sessionRequest = z.strictObject({
  channelId: uintString,
  wgPublicKey,
  issuedAt: z.int().nonnegative(),
  signature: signature65,
  /** Required to reconnect after a cut-off for non-payment. */
  latestReceipt: receiptRequest.optional(),
});

export const sessionResponse = z.object({
  serverPublicKey: wgPublicKey,
  endpoint: z.string(),
  clientAddress: z.ipv4(),
  pricePerMB: uintString,
  creditBytes: uintString,
  meterIntervalSec: z.int().positive(),
  receiptUrl: z.url(),
});

// ---------------------------------------------------------------- POST /v1/goodbye (inside the tunnel)

/** The client is leaving: the node stops serving and closes the channel now instead of near expiry. */
export const goodbyeRequest = z.strictObject({});
export const goodbyeResponse = z.object({ closing: z.boolean() });

export type ErrorCode = z.infer<typeof errorCode>;
export type InfoResponse = z.infer<typeof infoResponse>;
export type ReceiptRequest = z.infer<typeof receiptRequest>;
export type ReceiptResponse = z.infer<typeof receiptResponse>;
export type SessionRequest = z.infer<typeof sessionRequest>;
export type SessionResponse = z.infer<typeof sessionResponse>;

// What the daemon sends: the same shapes before parsing, with integers as decimal strings.
export type ErrorResponseWire = z.input<typeof errorResponse>;
export type GoodbyeResponseWire = z.input<typeof goodbyeResponse>;
export type InfoResponseWire = z.input<typeof infoResponse>;
export type ReceiptResponseWire = z.input<typeof receiptResponse>;
export type SessionResponseWire = z.input<typeof sessionResponse>;
