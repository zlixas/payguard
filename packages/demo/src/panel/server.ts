// The demo panel. Three sources, kept apart:
//   - agents' live reports (POST /report, with the run's token),
//   - the chain: every channel's open/close transactions, deposit, payout, times and gas,
//   - the node's /v1/info: price, credit and rate, for the attackers' loss bound.
// Receipts are built in the browser from these, and their money figures come from the chain.
// Served on :8080, which compose publishes on 127.0.0.1 only.
import { readFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { type Address, type Hash, createPublicClient, defineChain, erc20Abi, getAddress, http, parseEventLogs } from "viem";
import { channelVaultAbi } from "@payguard/protocol";
import { type DemoDeployment, NODE_URL, files, loadRoster, readJson, waitForFile } from "../common.ts";
import { type AgentRow, applyReport, isLoopbackHost, newRow } from "./state.ts";

const roster = loadRoster();
const rows = new Map<string, AgentRow>(roster.agents.map((a) => [a.id, newRow(a)]));
const byUser = new Map<string, AgentRow>();
const provider = { address: "", earned: "0", openChannels: 0, closedChannels: 0 };
const node = { pricePerMB: "0", creditBytes: "0", peerRateBytesPerSec: "0", meterIntervalSec: 1 };
const chainStats = { txs: 0, gasUsed: 0n, transferGas: 0n, transferGasMeasured: false };
const series: Array<{ t: number; mb: number; paid: number }> = [];
const pendingStops = new Set<string>();
/** ChannelOpened events seen before the agent's report named its address; applied once it does. */
const pendingOpens = new Map<string, (row: AgentRow) => Promise<void>>();
/**
 * The session starts with the first agent report, not when the panel starts: with `up.sh --wait` the
 * panel is up (and recorded) before any agent runs, and the clock and chart should not count that wait.
 */
let startedAt = Date.now();
let sessionStarted = false;
/** The node's tUSD8 balance before this session: earnings are measured from it, not from zero. */
let earnedBase: bigint | undefined;
let deployment: DemoDeployment | undefined;
let token = "";

// The browser files: an allowlist, nothing else on disk is reachable.
const STATIC: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/receipt.js": ["receipt.js", "text/javascript; charset=utf-8"],
  "/vendor/qrcode.js": ["vendor/qrcode.js", "text/javascript; charset=utf-8"],
};
const staticFile = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url));

async function body(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 16_384) break;
  }
  return s;
}

createServer(async (req, res) => {
  const url = (req.url ?? "/").split("?")[0]!;
  const agentRoute = url === "/report" || url.startsWith("/control/");
  // Everything a browser uses must come to a loopback name (see isLoopbackHost). Agents reach the
  // panel by its compose IP and are checked by token instead.
  if (!agentRoute && !isLoopbackHost(req.headers.host)) {
    res.writeHead(421).end();
    return;
  }
  const file = req.method === "GET" ? STATIC[url] : undefined;
  if (file) {
    res.writeHead(200, { "content-type": file[1], "cache-control": "no-store" }).end(staticFile(file[0]));
    return;
  }
  if (req.method === "GET" && url === "/api/snapshot") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(snapshot(), (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    return;
  }
  if (req.method === "GET" && url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const push = () => res.write(`data: ${JSON.stringify(snapshot(), (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n\n`);
    push();
    const timer = setInterval(push, 1000);
    req.once("close", () => clearInterval(timer));
    return;
  }
  // From the browser: stop an honest agent now. The custom header forces a CORS preflight, so a web
  // page on another origin cannot trigger it.
  const stop = /^\/api\/stop\/(agent-\d+)$/.exec(url);
  if (req.method === "POST" && stop) {
    const row = rows.get(stop[1]!);
    if (req.headers["x-payguard"] !== "stop" || !row || row.role !== "honest") {
      res.writeHead(403).end();
      return;
    }
    pendingStops.add(row.id);
    row.stopRequested = true;
    res.writeHead(204).end();
    return;
  }
  const authorized = token !== "" && req.headers.authorization === `Bearer ${token}`;
  // From an agent: is there a stop for me? Answered once.
  const control = /^\/control\/(agent-\d+)$/.exec(url);
  if (req.method === "GET" && control) {
    if (!authorized) {
      res.writeHead(401).end();
      return;
    }
    const stopNow = pendingStops.delete(control[1]!);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ stop: stopNow }));
    return;
  }
  if (req.method === "POST" && url === "/report") {
    if (!authorized) {
      res.writeHead(401).end();
      return;
    }
    try {
      const event = JSON.parse(await body(req)) as Record<string, unknown>;
      const row = rows.get(String(event.id));
      if (row) {
        if (!sessionStarted) {
          sessionStarted = true;
          startedAt = Date.now();
          series.length = 0;
        }
        applyReport(row, event);
        if (typeof event.user === "string") {
          const user = event.user.toLowerCase();
          byUser.set(user, row);
          const pending = pendingOpens.get(user);
          if (pending) {
            pendingOpens.delete(user);
            void pending(row);
          }
        }
      }
      res.writeHead(204).end();
    } catch {
      res.writeHead(400).end();
    }
    return;
  }
  res.writeHead(404).end();
}).listen(8080, "0.0.0.0", () => console.log("[panel] listening on :8080"));

function snapshot() {
  const agents = [...rows.values()];
  const receipts = agents.reduce((s, a) => s + a.receipts, 0);
  const honest = agents.filter((a) => a.role === "honest");
  const attackers = agents.filter((a) => a.role !== "honest");
  const done =
    honest.every((a) => a.status === "settled" || a.status === "error") &&
    attackers.every((a) => a.status === "CUT OFF" || a.status === "settled" || a.status === "error");
  return {
    mode: deployment?.mode,
    explorer: deployment?.explorer ?? null,
    startedAt,
    provider,
    node,
    totals: {
      receipts,
      onChainTxs: chainStats.txs,
      gasUsed: chainStats.gasUsed,
      transferGas: chainStats.transferGas,
      transferGasMeasured: chainStats.transferGasMeasured,
    },
    series,
    sessionDone: done,
    agents,
  };
}

/** Follows the vault: who opened which channel, how each one settled, when, and at what gas. */
async function watchChain(): Promise<void> {
  await waitForFile(files.deployment);
  deployment = readJson<DemoDeployment>(files.deployment);
  await waitForFile(`${files.keys}/report-token`);
  token = readFileSync(`${files.keys}/report-token`, "utf8").trim();
  const chain = defineChain({ id: deployment.chainId, name: "demo", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [deployment.rpcUrl] } } });
  const client = createPublicClient({ chain, transport: http() });
  const vault = getAddress(deployment.vault);
  const tokenAddress = getAddress(deployment.token);
  const blockTime = new Map<bigint, number>();
  const timeOf = async (n: bigint) => {
    if (!blockTime.has(n)) blockTime.set(n, Number((await client.getBlock({ blockNumber: n })).timestamp));
    return blockTime.get(n)!;
  };
  const gasOf = async (hash: Hash) => (await client.getTransactionReceipt({ hash })).gasUsed;
  let from = BigInt(deployment.deployBlock);
  for (;;) {
    try {
      if (!provider.address) {
        try {
          provider.address = getAddress(readJson<{ provider: string }>(files.node).provider);
          const info = (await (await fetch(`${NODE_URL}/v1/info`, { signal: AbortSignal.timeout(3000) })).json()) as {
            pricePerMB: string;
            billing: { creditBytes: string; peerRateBytesPerSec?: string; meterIntervalSec: number };
          };
          Object.assign(node, {
            pricePerMB: info.pricePerMB,
            creditBytes: info.billing.creditBytes,
            peerRateBytesPerSec: info.billing.peerRateBytesPerSec ?? "1250000",
            meterIntervalSec: info.billing.meterIntervalSec,
          });
        } catch {
          provider.address = "";
        }
      }
      const head = await client.getBlockNumber();
      while (from <= head) {
        const to = from + 899n < head ? from + 899n : head;
        const logs = await client.getLogs({ address: vault, fromBlock: from, toBlock: to });
        for (const e of parseEventLogs({ abi: channelVaultAbi, logs })) {
          if (e.eventName === "ChannelOpened") {
            provider.openChannels++;
            const opened = e;
            const apply = async (row: AgentRow) => {
              row.channelId = opened.args.channelId.toString();
              row.openTx = opened.transactionHash;
              row.chain.deposit = opened.args.deposit.toString();
              row.chain.openedAt = await timeOf(opened.blockNumber);
              const gas = await gasOf(opened.transactionHash);
              row.chain.openGas = gas.toString();
              chainStats.txs++;
              chainStats.gasUsed += gas;
            };
            const row = byUser.get(e.args.user.toLowerCase());
            if (row) await apply(row);
            else pendingOpens.set(e.args.user.toLowerCase(), apply);
          } else if (e.eventName === "ChannelClosed" || e.eventName === "ChannelRefunded") {
            provider.openChannels--;
            provider.closedChannels++;
            const row = [...rows.values()].find((r) => r.channelId === e.args.channelId.toString());
            if (!row) continue;
            row.closeTx = e.transactionHash;
            row.chain.state = e.eventName === "ChannelClosed" ? "closed" : "refunded";
            row.chain.closedAt = await timeOf(e.blockNumber);
            const gas = await gasOf(e.transactionHash);
            row.chain.closeGas = gas.toString();
            chainStats.txs++;
            chainStats.gasUsed += gas;
            if (e.eventName === "ChannelClosed") {
              row.chain.paidToProvider = e.args.paidToProvider.toString();
              row.chain.refundedToUser = e.args.refundedToUser.toString();
            } else {
              row.chain.paidToProvider = "0";
              row.chain.refundedToUser = e.args.refundedToUser.toString();
            }
            if (row.status !== "CUT OFF") row.status = "settled";
          }
        }
        from = to + 1n;
      }
      if (provider.address) {
        const balance = await client.readContract({ address: tokenAddress, abi: erc20Abi, functionName: "balanceOf", args: [provider.address as Address] });
        // A node wallet reused from an earlier run still holds that run's earnings.
        earnedBase ??= balance;
        provider.earned = (balance - earnedBase).toString();
      }
      // What paying each receipt as its own token transfer would cost, measured on this chain.
      if (!chainStats.transferGasMeasured) {
        const payer = [...rows.values()].find((r) => r.address && r.chain.deposit);
        if (payer && provider.address) {
          try {
            chainStats.transferGas = await client.estimateContractGas({ address: tokenAddress, abi: erc20Abi, functionName: "transfer", args: [provider.address as Address, 1n], account: payer.address as Address });
            chainStats.transferGasMeasured = true;
          } catch {
            chainStats.transferGas = 35_000n; // a typical ERC-20 transfer, until it can be measured
          }
        }
      }
      const agents = [...rows.values()];
      if (sessionStarted) series.push({
        t: Math.round((Date.now() - startedAt) / 1000),
        mb: agents.reduce((s, a) => s + Number(a.usedBytes), 0) / 1e6,
        paid: agents.reduce((s, a) => s + Number(a.chain.paidToProvider ?? a.paid), 0) / 1e6,
      });
      if (series.length > 600) series.shift();
    } catch (err) {
      console.error(`[panel] chain: ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(2000);
  }
}

void watchChain();
