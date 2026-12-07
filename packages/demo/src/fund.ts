// Testnet demo funding, run on your machine:
//   node packages/demo/src/fund.ts            prints the plan; sends nothing
//   node packages/demo/src/fund.ts --send     asks for the provider keystore password and "yes", then sends
// Tops every agent up to its budget in tUSD8 plus a little tQDAY for gas, and the demo node up to
// its gas allowance, from the `provider` wallet. Only shortfalls are sent, so re-running is safe.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { type Address, createPublicClient, createWalletClient, erc20Abi, formatEther, formatUnits, getAddress, http, parseEther, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { aevumTestnet, aevumTestnetDeployment, decryptKeystore } from "@payguard/protocol";
import { promptHidden } from "@payguard/client/terminal.ts";
import { loadRoster } from "./common.ts";
import { DEMO_DIR, agentAddresses } from "./wallets.ts";

export const PROVIDER: Address = "0x1CDf3FEF634C1c1607d8B7Fd7C373DA8Ef1EC236";
export const DEMO_NODE: Address = getAddress(process.env.DEMO_NODE_ADDRESS ?? "0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84");
/** Gas for one permit open() (~220k gas) and one transfer back, with room to spare at 1 gwei. */
export const AGENT_GAS = parseEther("0.002");
/** Gas for the node's ten close() calls (~85k gas each) and a sweep, with room to spare. */
export const NODE_GAS = parseEther("0.02");

const pub = createPublicClient({ chain: aevumTestnet, transport: http() });
const token = aevumTestnetDeployment.token;
const explorer = aevumTestnet.blockExplorers.default.url;

type Line = { to: Address; who: string; asset: "tUSD8" | "tQDAY"; target: bigint; have: bigint; send: bigint };

async function plan(): Promise<Line[]> {
  const roster = loadRoster(`${DEMO_DIR}agents.json`);
  const addresses = agentAddresses();
  const lines: Line[] = [];
  for (const a of roster.agents) {
    const to = addresses.get(a.id)!;
    const [tusd, native] = await Promise.all([
      pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [to] }),
      pub.getBalance({ address: to }),
    ]);
    const budget = parseUnits(a.budget, 6);
    lines.push({ to, who: `${a.id} ${a.name} (${a.role})`, asset: "tUSD8", target: budget, have: tusd, send: budget > tusd ? budget - tusd : 0n });
    lines.push({ to, who: `${a.id} ${a.name} (${a.role})`, asset: "tQDAY", target: AGENT_GAS, have: native, send: AGENT_GAS > native ? AGENT_GAS - native : 0n });
  }
  const nodeNative = await pub.getBalance({ address: DEMO_NODE });
  lines.push({ to: DEMO_NODE, who: "demo-node (the provider in the demo)", asset: "tQDAY", target: NODE_GAS, have: nodeNative, send: NODE_GAS > nodeNative ? NODE_GAS - nodeNative : 0n });
  return lines;
}

const fmt = (l: Line, v: bigint) => (l.asset === "tUSD8" ? formatUnits(v, 6) : formatEther(v));

async function main() {
  const lines = await plan();
  const [providerTusd, providerNative] = await Promise.all([
    pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [PROVIDER] }),
    pub.getBalance({ address: PROVIDER }),
  ]);
  console.log(`From provider ${PROVIDER} (has ${formatUnits(providerTusd, 6)} tUSD8, ${formatEther(providerNative)} tQDAY)\n`);
  console.log(`${"to".padEnd(44)}${"who".padEnd(38)}${"asset".padEnd(7)}${"target".padStart(10)}${"has".padStart(10)}${"send".padStart(10)}`);
  for (const l of lines) {
    console.log(`${l.to.padEnd(44)}${l.who.padEnd(38)}${l.asset.padEnd(7)}${fmt(l, l.target).padStart(10)}${fmt(l, l.have).padStart(10)}${fmt(l, l.send).padStart(10)}`);
  }
  const todo = lines.filter((l) => l.send > 0n);
  const sumTusd = todo.filter((l) => l.asset === "tUSD8").reduce((s, l) => s + l.send, 0n);
  const sumNative = todo.filter((l) => l.asset === "tQDAY").reduce((s, l) => s + l.send, 0n);
  const gas = BigInt(todo.length) * 60_000n * (await pub.getGasPrice());
  console.log(`\nTotal to send: ${formatUnits(sumTusd, 6)} tUSD8 and ${formatEther(sumNative)} tQDAY in ${todo.length} transactions (gas ≈ ${formatEther(gas)} tQDAY)`);
  if (sumTusd > providerTusd || sumNative + gas > providerNative) throw new Error("the provider wallet cannot cover this plan");
  if (!process.argv.includes("--send")) {
    console.log("\nNothing sent. To send: node packages/demo/src/fund.ts --send");
    return;
  }
  if (todo.length === 0) return console.log("Everything is funded already.");

  const json = readFileSync(`${homedir()}/.foundry/keystores/provider`, "utf8");
  const account = privateKeyToAccount(decryptKeystore(json, await promptHidden('Password for keystore "provider": ')));
  if (getAddress(account.address) !== PROVIDER) throw new Error(`the provider keystore unlocks ${account.address}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Send ${todo.length} transactions from ${PROVIDER}? Type "yes": `)).trim();
  rl.close();
  if (answer !== "yes") return console.log("Nothing sent.");

  const wallet = createWalletClient({ account, chain: aevumTestnet, transport: http() });
  for (const l of todo) {
    const hash =
      l.asset === "tUSD8"
        ? await wallet.writeContract({ address: token, abi: erc20Abi, functionName: "transfer", args: [l.to, l.send], type: "legacy" })
        : await wallet.sendTransaction({ to: l.to, value: l.send, type: "legacy" });
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    console.log(`${receipt.status === "success" ? "ok  " : "FAIL"} ${fmt(l, l.send)} ${l.asset} → ${l.who}: ${explorer}/tx/${hash}`);
    if (receipt.status !== "success") throw new Error("a funding transaction failed; stopping");
  }
  console.log("Funded.");
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
