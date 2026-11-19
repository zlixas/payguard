import { type Address, defineChain } from "viem";

export const aevumTestnet = defineChain({
  id: 44005,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "QDay", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc-test.qday.info"] } },
  blockExplorers: { default: { name: "Aevum Explorer", url: "https://explorer-test.qday.info" } },
});

/** Local anvil fork of Aevum (`anvil --fork-url ... --chain-id 440050`), used by tests and the Docker demo. */
export const aevumLocalFork = defineChain({
  ...aevumTestnet,
  id: 440050,
  name: "Aevum local fork",
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  blockExplorers: undefined,
});

export type Deployment = {
  chainId: number;
  vault: Address;
  token: Address;
  /** First block worth scanning for vault events. */
  deployBlock: bigint;
};

/** ChannelVault on QDay Aevum Testnet (see README: Deployment). */
export const aevumTestnetDeployment: Deployment = {
  chainId: aevumTestnet.id,
  vault: "0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6",
  token: "0x456569838f1d43009A91ebA4263147Afd7233483",
  deployBlock: 3568366n,
};

export const TUSD8_DECIMALS = 6;
