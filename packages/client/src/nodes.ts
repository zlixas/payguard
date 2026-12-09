import { type Address } from "viem";

/**
 * A node this client trusts, pinned by provider address and WireGuard key. A node whose /v1/info or
 * handshake disagrees with its pin is refused before any money moves (provider) or any traffic flows
 * (WireGuard key). The pin comes from the node's operator, never from the node itself: pass it with
 * --pin-file or PAYGUARD_PIN_FILE (see network.ts loadPin).
 */
export type PinnedNode = {
  url: string;
  provider: Address;
  wgPublicKey: string;
  /** host:port clients send WireGuard traffic to. The node's own answer is never used instead. */
  endpoint: string;
};

/**
 * Built-in pins for public nodes. Empty: the first public node (early December 2026) has been shut
 * down, and no other public node runs. Any value added here must also be published in README.md;
 * test/nodes.test.ts checks that.
 */
export const PINNED_NODES: readonly PinnedNode[] = [];

export function findPinnedNode(url: string): PinnedNode | undefined {
  const normalized = url.replace(/\/+$/, "");
  return PINNED_NODES.find((n) => n.url === normalized);
}
