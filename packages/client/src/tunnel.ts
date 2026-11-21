import { type Dispatcher } from "undici";

/** What the exit check found: one line for the user, and a reason to stop if something is wrong. */
export type ExitReport = { line: string; problem?: string };

/**
 * A running tunnel to the node, either an app-level proxy (wireproxy, the default) or the whole
 * machine (wg-quick, --full-tunnel). The pay loop only needs these four things from it.
 */
export interface Tunnel {
  /** Bytes the node will bill since the tunnel came up: exact (proxy) or an upper bound (full tunnel). */
  used(): Promise<bigint>;
  /** How to reach 10.8.0.1 (receipts, goodbye): through the proxy, or undefined to use OS routes. */
  readonly dispatcher: Dispatcher | undefined;
  exitCheck(): Promise<ExitReport>;
  down(): Promise<void>;
}
