// Offline demo setup, run once by the `setup` container against the `chain` (anvil) container:
// deploys MockTUSD8 and the real ChannelVault bytecode, mints tUSD8 to every agent, and writes
// encrypted keystores for the node and the agents plus /shared/deployment.json.
// Keys come from anvil's public development mnemonic: they guard nothing outside this anvil.
// up.sh starts every offline run from an empty shared volume, so there is no stale state to reuse.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Abi, type Hex, createPublicClient, createWalletClient, defineChain, http, parseUnits, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { encryptKeystore } from "@payguard/protocol";
import { type DemoDeployment, IP, files, loadRoster } from "./common.ts";

const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's, public
const RPC = process.env.RPC_URL ?? `http://${IP.chain}:8545`;
const OUT = process.env.CONTRACTS_OUT ?? "/app/contracts/out";

const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http() });
const account = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const artifact = (name: string) => JSON.parse(readFileSync(`${OUT}/${name}.sol/${name}.json`, "utf8")) as { abi: Abi; bytecode: { object: Hex } };

async function waitForChain(): Promise<void> {
  for (let i = 0; i < 120; i++) {
    try {
      await pub.getBlockNumber();
      return;
    } catch {
      await sleep(500);
    }
  }
  throw new Error(`no chain at ${RPC}`);
}

async function main() {
  await waitForChain();
  const roster = loadRoster();
  // Account 0 deploys, 1 is the node (provider), 2 receives swept earnings, 3.. are the agents.
  const deployer = createWalletClient({ account: account(0), chain, transport: http() });
  const node = account(1);
  const cold = account(2).address;

  const mock = artifact("MockTUSD8");
  const vaultArtifact = artifact("ChannelVault");
  const tokenTx = await deployer.deployContract({ abi: mock.abi, bytecode: mock.bytecode.object });
  const token = (await pub.waitForTransactionReceipt({ hash: tokenTx })).contractAddress!;
  const vaultTx = await deployer.deployContract({ abi: vaultArtifact.abi, bytecode: vaultArtifact.bytecode.object, args: [token] });
  const vaultReceipt = await pub.waitForTransactionReceipt({ hash: vaultTx });
  const vault = vaultReceipt.contractAddress!;
  console.log(`[setup] MockTUSD8 ${token}, ChannelVault ${vault}`);

  // One password for every throwaway keystore of this run, handed over in a 0600 file.
  mkdirSync(files.keys, { recursive: true, mode: 0o700 });
  const password = toHex(randomBytes(16)).slice(2);
  writeFileSync(join(files.keys, "password"), password, { mode: 0o600 });
  writeFileSync(join(files.keys, "node.json"), encryptKeystore(toPrivateKey(1), password), { mode: 0o600 });
  // The panel accepts reports only with this run's token.
  writeFileSync(join(files.keys, "report-token"), toHex(randomBytes(16)).slice(2), { mode: 0o600 });

  for (const [i, a] of roster.agents.entries()) {
    const idx = 3 + i;
    writeFileSync(join(files.keys, `${a.id}.json`), encryptKeystore(toPrivateKey(idx), password), { mode: 0o600 });
    const amount = parseUnits(a.budget, 6) * 2n; // twice the budget: room for the deposit and a rerun
    const hash = await deployer.writeContract({ address: token, abi: mock.abi, functionName: "mint", args: [account(idx).address, amount] });
    await pub.waitForTransactionReceipt({ hash });
    console.log(`[setup] ${a.id} (${a.name}, ${a.role}) ${account(idx).address}: minted ${Number(amount) / 1e6} tUSD8`);
  }

  const deployment: DemoDeployment = {
    mode: "offline",
    chainId: chain.id,
    rpcUrl: RPC,
    vault,
    token,
    deployBlock: vaultReceipt.blockNumber.toString(),
    permit: { name: "tUSD8", version: "1" }, // MockTUSD8 is ERC20Permit("tUSD8"): version "1"
    explorer: null,
    sweepTo: cold,
  };
  // Written last: the provider and the agents start when this file appears.
  writeFileSync(files.deployment, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log(`[setup] node ${node.address}; wrote ${files.deployment}`);
}

function toPrivateKey(index: number): Hex {
  const key = account(index).getHdKey().privateKey;
  if (!key) throw new Error("no private key");
  return toHex(key);
}


main().catch((err) => {
  console.error(`[setup] ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
