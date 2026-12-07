// Testnet demo clean-up, run on your machine after ./demo/down.sh:
//   node packages/demo/src/collect.ts            prints the plan; sends nothing
//   node packages/demo/src/collect.ts --send     asks for the demo-node keystore password and "yes", then sends
// Returns everything the demo wallets still hold to the provider wallet:
//   1. refunds every agent channel that is still open and has expired (the vault lets only the
//      channel's own user refund, so each refund is signed by that agent's key);
//   2. sends each agent's and the demo node's whole tUSD8 balance to the provider;
//   3. sends their tQDAY to the provider, less the fee of that last transfer.
// Everything is read from the chain when the script runs, so re-running is safe. The recipient is
// fixed to the provider wallet; there is no option to send anywhere else.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { type Account, type Address, createPublicClient, createWalletClient, erc20Abi, formatEther, formatUnits, getAddress, http, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { aevumTestnet, aevumTestnetDeployment, channelVaultAbi, decryptKeystore, readPasswordFile } from "@payguard/protocol";
import { promptHidden } from "@payguard/client/terminal.ts";
import { loadRoster } from "./common.ts";
import { DEMO_NODE, PROVIDER } from "./fund.ts";
import { DEMO_DIR, WALLETS, agentAddresses } from "./wallets.ts";

/** Only for a rehearsal against a local fork (anvil --fork-url …); the default is the real testnet. */
const rpcUrl = process.env.COLLECT_RPC_URL ?? aevumTestnet.rpcUrls.default.http[0];
const pub = createPublicClient({ chain: aevumTestnet, transport: http(rpcUrl) });
const { vault, token } = aevumTestnetDeployment;
const explorer = aevumTestnet.blockExplorers.default.url;
const NATIVE_TRANSFER_GAS = 21_000n;

type Wallet = { id: string; who: string; address: Address };
type Channel = { id: bigint; user: Address; provider: Address; expiry: bigint; deposit: bigint };

const argValue = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const clock = (unix: bigint) => new Date(Number(unix) * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function wallets(): Wallet[] {
  const addresses = agentAddresses();
  const list = loadRoster(`${DEMO_DIR}agents.json`).agents.map((a) => ({ id: a.id, who: `${a.id} ${a.name} (${a.role})`, address: getAddress(addresses.get(a.id)!) }));
  return [...list, { id: "demo-node", who: "demo-node", address: DEMO_NODE }];
}

/** Every channel still open (a closed or refunded channel is deleted, so its user reads as zero). */
async function openChannels(): Promise<Channel[]> {
  const last = await pub.readContract({ address: vault, abi: channelVaultAbi, functionName: "lastChannelId" });
  const open: Channel[] = [];
  for (let id = 1n; id <= last; id++) {
    const [user, expiry, provider, , deposit] = await pub.readContract({ address: vault, abi: channelVaultAbi, functionName: "channels", args: [id] });
    if (user !== zeroAddress) open.push({ id, user: getAddress(user), provider: getAddress(provider), expiry: BigInt(expiry), deposit });
  }
  return open;
}

async function balances(address: Address) {
  const [tusd, native] = await Promise.all([pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [address] }), pub.getBalance({ address })]);
  return { tusd, native };
}

async function printBalances(title: string, list: Wallet[]) {
  console.log(`\n${title}`);
  for (const w of [...list, { id: "provider", who: "provider (receives)", address: PROVIDER }]) {
    const b = await balances(w.address);
    console.log(`  ${w.who.padEnd(30)} ${w.address}  ${formatUnits(b.tusd, 6).padStart(10)} tUSD8  ${formatEther(b.native).padStart(22)} tQDAY`);
  }
}

function unlock(w: Wallet, nodePassword: string | undefined): Account {
  const account =
    w.id === "demo-node"
      ? privateKeyToAccount(decryptKeystore(readFileSync(`${homedir()}/.foundry/keystores/demo-node`, "utf8"), nodePassword!))
      : privateKeyToAccount(decryptKeystore(readFileSync(`${WALLETS}/${w.id}.json`, "utf8"), readPasswordFile(`${DEMO_DIR}secrets/${w.id}.pass`)));
  if (getAddress(account.address) !== w.address) throw new Error(`the keystore for ${w.id} unlocks ${account.address}, not ${w.address}`);
  return account;
}

async function main() {
  if ((await pub.getChainId()) !== aevumTestnet.id) throw new Error("the RPC is not QDay Aevum Testnet");
  const list = wallets();
  const ours = new Set(list.map((w) => w.address));
  const now = (await pub.getBlock()).timestamp;
  const channels = (await openChannels()).filter((c) => ours.has(c.user) || c.provider === DEMO_NODE);
  const gasPrice = await pub.getGasPrice();

  console.log(`Collecting to provider ${PROVIDER}. Chain time ${clock(now)}, gas price ${formatUnits(gasPrice, 9)} gwei.\n`);
  const refunds = channels.filter((c) => ours.has(c.user) && c.expiry <= now);
  // Only our own agents' channels hold the run back. Anyone can open a channel to the demo node; such a
  // channel is shown but never blocks the clean-up (its deposit is not ours to collect).
  const waiting = channels.filter((c) => ours.has(c.user) && c.expiry > now);
  for (const c of channels) {
    const user = list.find((w) => w.address === c.user)?.who;
    if (!user) console.log(`  channel #${c.id} (user ${c.user}, not a demo agent) to the demo node: ignored`);
    else if (c.expiry <= now) console.log(`  channel #${c.id} (${user}): open and expired: refund ${formatUnits(c.deposit, 6)} tUSD8 to the agent, signed by its own key`);
    else console.log(`  channel #${c.id} (${user}): open until ${clock(c.expiry)}: the node may still close it; the refund is possible only after that`);
  }
  if (!channels.length) console.log("  no open channels");

  let txs = 0;
  console.log("");
  for (const w of list) {
    const b = await balances(w.address);
    const refund = refunds.filter((c) => c.user === w.address).reduce((s, c) => s + c.deposit, 0n);
    const tusd = b.tusd + refund;
    const n = refunds.filter((c) => c.user === w.address).length + (tusd > 0n ? 1 : 0) + 1;
    txs += n;
    console.log(`  ${w.who.padEnd(30)} send ${formatUnits(tusd, 6).padStart(10)} tUSD8 and ~${formatEther(b.native).padStart(22)} tQDAY (less fees) in ${n} tx`);
  }
  console.log(`\n${txs} transactions in all (≈ ${formatEther(BigInt(txs) * 60_000n * gasPrice)} tQDAY in fees).`);

  if (!process.argv.includes("--send")) {
    console.log("\nNothing sent. Stop the demo first (./demo/down.sh), then: node packages/demo/src/collect.ts --send");
    return;
  }
  if (waiting.length) throw new Error(`channel(s) ${waiting.map((c) => `#${c.id}`).join(", ")} have not expired yet (last at ${clock(waiting.reduce((m, c) => (c.expiry > m ? c.expiry : m), 0n))}); run again after that`);

  const passFile = argValue("--node-password-file");
  const nodePassword = passFile ? readPasswordFile(passFile) : await promptHidden('Password for keystore "demo-node": ');
  const accounts = new Map(list.map((w) => [w.id, unlock(w, nodePassword)]));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Send about ${txs} transactions, all to ${PROVIDER}? Type "yes": `)).trim();
  rl.close();
  if (answer !== "yes") return console.log("Nothing sent.");

  const done = async (what: string, hash: `0x${string}`) => {
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    console.log(`${receipt.status === "success" ? "ok  " : "FAIL"} ${what}: ${explorer}/tx/${hash}`);
    if (receipt.status !== "success") throw new Error("a transaction failed; stopping (re-running is safe)");
  };
  for (const w of list) {
    const wallet = createWalletClient({ account: accounts.get(w.id)!, chain: aevumTestnet, transport: http(rpcUrl) });
    // Refunds first: they need this wallet's gas, which is swept last.
    for (const c of refunds.filter((r) => r.user === w.address)) {
      await done(`${w.id} refund(#${c.id}) ${formatUnits(c.deposit, 6)} tUSD8`, await wallet.writeContract({ address: vault, abi: channelVaultAbi, functionName: "refund", args: [c.id], type: "legacy", gasPrice }));
    }
    const { tusd } = await balances(w.address);
    if (tusd > 0n) {
      await done(`${w.id} ${formatUnits(tusd, 6)} tUSD8 → provider`, await wallet.writeContract({ address: token, abi: erc20Abi, functionName: "transfer", args: [PROVIDER, tusd], type: "legacy", gasPrice }));
    }
    const { native } = await balances(w.address);
    const value = native - NATIVE_TRANSFER_GAS * gasPrice;
    if (value > 0n) {
      await done(`${w.id} ${formatEther(value)} tQDAY → provider`, await wallet.sendTransaction({ to: PROVIDER, value, gas: NATIVE_TRANSFER_GAS, gasPrice, type: "legacy" }));
    }
  }
  await printBalances("Balances left:", list);
}

main().catch((err) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
