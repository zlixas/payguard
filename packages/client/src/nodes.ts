import { type Address } from "viem";

/**
 * Nodes this client trusts, pinned by provider address and WireGuard key. The same values are
 * published in README.md ("Public node"); test/nodes.test.ts fails if the two ever differ.
 * A node whose /v1/info or handshake disagrees with its pin is refused before any money moves
 * (provider) or any traffic flows (WireGuard key).
 */
export type PinnedNode = {
  url: string;
  provider: Address;
  wgPublicKey: string;
  /** host:port clients send WireGuard traffic to. The node's own answer is never used instead. */
  endpoint: string;
};

export const PINNED_NODES: readonly PinnedNode[] = [
  {
    url: "https://188-240-81-16.sslip.io",
    provider: "0x7343B9755cCa156AE47081ef701122cd07acaC7B",
    wgPublicKey: "b7uGf7n6BXnDl1A8we6/Q7xPjl7hpnr82owCVTD+aCk=",
    endpoint: "188.240.81.16:51820",
  },
];

export function findPinnedNode(url: string): PinnedNode | undefined {
  const normalized = url.replace(/\/+$/, "");
  return PINNED_NODES.find((n) => n.url === normalized);
}
