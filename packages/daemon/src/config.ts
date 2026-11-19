import { readFileSync } from "node:fs";
import { address, uintString } from "@payguard/protocol";
import { z } from "zod";

const listen = z.strictObject({ host: z.string().min(1), port: z.int().min(1).max(65535) });

/**
 * The daemon's JSON config (/etc/payguard/daemon.json). Every field is required: the install script
 * writes all of them, so nothing silently falls back to a default. Unknown fields are an error.
 */
export const configSchema = z.strictObject({
  chainId: z.int().positive(),
  rpcUrl: z.url(),
  vault: address,
  token: address,
  deployBlock: uintString,
  /** Blocks to wait before trusting an event. */
  confirmations: z.int().nonnegative(),
  /** eth_getLogs range per request (Aevum allows at most 1000). */
  logChunkBlocks: z.int().min(1).max(1000),
  pollIntervalSec: z.int().positive(),

  keystorePath: z.string().min(1),
  /** Used only when systemd does not provide $CREDENTIALS_DIRECTORY/node-keystore-password. */
  keystorePasswordFile: z.string().min(1).optional(),

  /** Cold wallet that receives swept earnings. */
  sweepTo: address,
  /** Sweep once the node holds at least this much tUSD8 (base units). */
  sweepThreshold: uintString,
  /** Warn when the node's tQDAY balance (wei) drops below this. */
  lowGasWarnWei: uintString,

  pricePerMB: uintString.refine((v) => v > 0n, "must be positive"),
  creditBytes: uintString,
  meterIntervalSec: z.int().positive(),

  closeMarginSec: z.int().positive(),
  minSessionSec: z.int().nonnegative(),
  clockToleranceSec: z.int().positive(),
  alarmBeforeExpirySec: z.int().positive(),
  /** Re-send a close with a higher gas price if it is not mined within this time. */
  replaceAfterSec: z.int().positive(),

  maxPeers: z.int().positive(),
  wgInterface: z.string().regex(/^[A-Za-z0-9_.-]{1,15}$/),
  /** What clients put in their WireGuard config, e.g. "188.240.81.16:51820". */
  wgEndpoint: z.string().min(1),

  /** Behind Caddy, on loopback. */
  publicListen: listen,
  /** Inside the tunnel only, e.g. 10.8.0.1:7001. */
  receiptListen: listen,
  receiptUrl: z.url(),
  /** Requests per minute per client IP on the public API. */
  sessionRatePerMin: z.int().positive(),
  /** Receipts per second per tunnel address. */
  receiptRatePerSec: z.int().positive(),

  dataDir: z.string().min(1),
});

export type DaemonConfig = z.infer<typeof configSchema>;

export function loadConfig(path: string): DaemonConfig {
  const parsed = configSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`invalid config ${path}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
