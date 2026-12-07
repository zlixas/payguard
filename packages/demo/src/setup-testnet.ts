// Testnet demo setup, run once by the `setup` container. Sends nothing: it checks that every wallet
// is funded (demo/fund.ts does the funding, on your machine) and writes /shared/deployment.json for
// QDay Aevum Testnet, starting the event scan at the current block.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, erc20Abi, formatEther, formatUnits, getAddress, http, parseEther, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { aevumTestnet, aevumTestnetDeployment, channelVaultAbi, decryptKeystore, readPasswordFile } from "@payguard/protocol";
import { type DemoDeployment, files, loadRoster } from "./common.ts";

const PROVIDER = getAddress(process.env.SWEEP_TO ?? "0x1CDf3FEF634C1c1607d8B7Fd7C373DA8Ef1EC236");
const DEMO_NODE = getAddress(process.env.DEMO_NODE_ADDRESS ?? "");
const WALLETS = process.env.AGENT_KEYSTORE_DIR ?? "/wallets";
const PASSWORD = process.env.AGENT_PASSWORD_FILE ?? "/run/secrets/agents_password";

async function main() {
  const pub = createPublicClient({ chain: aevumTestnet, transport: http() });
  const d = aevumTestnetDeployment;
  if ((await pub.getChainId()) !== d.chainId) throw new Error("the RPC is not QDay Aevum Testnet");
  if (getAddress(await pub.readContract({ address: d.vault, abi: channelVaultAbi, functionName: "token" })) !== getAddress(d.token)) throw new Error("the vault is not bound to tUSD8");

  const password = readPasswordFile(PASSWORD);
  const missing: string[] = [];
  for (const a of loadRoster().agents) {
    const address = privateKeyToAccount(decryptKeystore(readFileSync(`${WALLETS}/${a.id}.json`, "utf8"), password)).address;
    const [tusd, native] = await Promise.all([
      pub.readContract({ address: d.token, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
      pub.getBalance({ address }),
    ]);
    const need = parseUnits(a.budget, 6);
    console.log(`[setup] ${a.id} ${a.name} ${address}: ${formatUnits(tusd, 6)} tUSD8, ${formatEther(native)} tQDAY`);
    if (tusd < need || native < parseEther("0.001")) missing.push(a.id);
  }
  const nodeGas = await pub.getBalance({ address: DEMO_NODE });
  console.log(`[setup] demo-node ${DEMO_NODE}: ${formatEther(nodeGas)} tQDAY`);
  if (nodeGas < parseEther("0.005")) missing.push("demo-node");
  if (missing.length) throw new Error(`not funded: ${missing.join(", ")}. Run on your machine: node packages/demo/src/fund.ts --send`);

  mkdirSync(files.keys, { recursive: true, mode: 0o700 });
  writeFileSync(`${files.keys}/report-token`, randomBytes(16).toString("hex"), { mode: 0o600 });
  const head = await pub.getBlockNumber();
  const deployment: DemoDeployment = {
    mode: "testnet",
    chainId: d.chainId,
    rpcUrl: aevumTestnet.rpcUrls.default.http[0],
    vault: d.vault,
    token: d.token,
    // The demo node is new: nothing to replay from before this run.
    deployBlock: (head - 5n).toString(),
    permit: d.permit,
    explorer: aevumTestnet.blockExplorers.default.url,
    sweepTo: PROVIDER,
  };
  writeFileSync(files.deployment, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log(`[setup] testnet run from block ${head}; wrote ${files.deployment}`);
}

main().catch((err) => {
  console.error(`[setup] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
