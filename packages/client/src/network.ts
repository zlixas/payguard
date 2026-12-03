// Which chain, vault and node the client talks to. By default: QDay Aevum Testnet and the pinned
// public node. The Docker demo passes files instead (an anvil chain, a node inside the compose network).
import { readFileSync } from "node:fs";
import { type Address, type Chain, defineChain, getAddress } from "viem";
import { type Deployment, aevumTestnet, aevumTestnetDeployment, isWgKey } from "@payguard/protocol";
import { type PinnedNode, findPinnedNode } from "./nodes.ts";

export type Network = { deployment: Deployment; chain: Chain; explorer: string | undefined };

export const aevumNetwork: Network = {
  deployment: aevumTestnetDeployment,
  chain: aevumTestnet,
  explorer: aevumTestnet.blockExplorers.default.url,
};

/**
 * A deployment file, as the demo's setup writes it:
 * { chainId, rpcUrl, vault, token, deployBlock, permit: { name, version }, explorer? }
 */
export function loadNetwork(file: string | undefined): Network {
  if (!file) return aevumNetwork;
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const chainId = Number(raw.chainId);
  const rpcUrl = String(raw.rpcUrl);
  const permit = raw.permit as { name?: unknown; version?: unknown } | undefined;
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error(`${file}: bad chainId`);
  if (!/^https?:\/\//.test(rpcUrl)) throw new Error(`${file}: bad rpcUrl`);
  if (typeof permit?.name !== "string" || typeof permit.version !== "string") throw new Error(`${file}: bad permit domain`);
  const explorer = typeof raw.explorer === "string" ? raw.explorer : undefined;
  return {
    deployment: {
      chainId,
      vault: getAddress(String(raw.vault)),
      token: getAddress(String(raw.token)),
      deployBlock: BigInt(String(raw.deployBlock ?? "0")),
      permit: { name: permit.name, version: permit.version },
    },
    chain: defineChain({
      id: chainId,
      name: `chain ${chainId}`,
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    }),
    explorer,
  };
}

/**
 * The pin for `url`: from `file` when given (the demo node writes its own at start-up, inside a
 * closed compose network), otherwise from the built-in list of public nodes.
 */
export function loadPin(url: string, file: string | undefined): PinnedNode | undefined {
  if (!file) return findPinnedNode(url);
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const pin: PinnedNode = {
    url: String(raw.url).replace(/\/+$/, ""),
    provider: getAddress(String(raw.provider)) as Address,
    wgPublicKey: String(raw.wgPublicKey),
    endpoint: String(raw.endpoint),
  };
  if (!isWgKey(pin.wgPublicKey)) throw new Error(`${file}: bad wgPublicKey`);
  return pin.url === url.replace(/\/+$/, "") ? pin : undefined;
}

export function txLink(net: Network, hash: string): string {
  return net.explorer ? `${net.explorer}/tx/${hash}` : hash;
}
