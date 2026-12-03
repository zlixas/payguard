// The demo panel: agents' live reports + what the chain says about every channel (tx links come from
// the chain, not from the agents' own claims) + the node's earnings. Served on :8080, which compose
// publishes on 127.0.0.1 only; reports need the run's random token.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { type Address, createPublicClient, defineChain, erc20Abi, getAddress, http, parseEventLogs } from "viem";
import { channelVaultAbi } from "@payguard/protocol";
import { type DemoDeployment, files, loadRoster, readJson, waitForFile } from "../common.ts";
import { type AgentRow, applyReport, newRow } from "./state.ts";

const roster = loadRoster();
const rows = new Map<string, AgentRow>(roster.agents.map((a) => [a.id, newRow(a)]));
const byUser = new Map<string, AgentRow>();
const provider = { address: "", earned: "0", nativeWei: "0", openChannels: 0, closedChannels: 0 };
let deployment: DemoDeployment | undefined;
let token = "";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");

createServer(async (req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
    return;
  }
  if (req.method === "GET" && req.url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const push = () => res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    push();
    const timer = setInterval(push, 1000);
    req.once("close", () => clearInterval(timer));
    return;
  }
  if (req.method === "POST" && req.url === "/report") {
    if (!token || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16_384) break;
    }
    try {
      const event = JSON.parse(body) as Record<string, unknown>;
      const row = rows.get(String(event.id));
      if (row) {
        applyReport(row, event);
        if (typeof event.user === "string") byUser.set(event.user.toLowerCase(), row);
      }
      res.writeHead(204).end();
    } catch {
      res.writeHead(400).end();
    }
    return;
  }
  res.writeHead(404).end();
}).listen(8080, "0.0.0.0", () => console.log("[panel] http://127.0.0.1:8080"));

function snapshot() {
  return { mode: deployment?.mode, explorer: deployment?.explorer ?? null, provider, agents: [...rows.values()] };
}

/** Follows the vault: who opened which channel, and how each one settled. */
async function watchChain(): Promise<void> {
  await waitForFile(files.deployment);
  deployment = readJson<DemoDeployment>(files.deployment);
  token = readFileSync(`${files.keys}/report-token`, "utf8").trim();
  const chain = defineChain({ id: deployment.chainId, name: "demo", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [deployment.rpcUrl] } } });
  const client = createPublicClient({ chain, transport: http() });
  const vault = getAddress(deployment.vault);
  let from = BigInt(deployment.deployBlock);
  for (;;) {
    try {
      if (!provider.address) {
        await waitForFile(files.node, 0).catch(() => undefined);
        try {
          provider.address = getAddress(readJson<{ provider: string }>(files.node).provider);
        } catch {
          // the node has not written its pin yet
        }
      }
      const head = await client.getBlockNumber();
      while (from <= head) {
        const to = from + 899n < head ? from + 899n : head;
        const logs = await client.getLogs({ address: vault, fromBlock: from, toBlock: to });
        for (const e of parseEventLogs({ abi: channelVaultAbi, logs })) {
          if (e.eventName === "ChannelOpened") {
            const row = byUser.get(e.args.user.toLowerCase());
            if (row) {
              row.channelId = e.args.channelId.toString();
              row.openTx = e.transactionHash;
            }
            provider.openChannels++;
          } else if (e.eventName === "ChannelClosed" || e.eventName === "ChannelRefunded") {
            const row = [...rows.values()].find((r) => r.channelId === e.args.channelId.toString());
            if (row) {
              row.closeTx = e.transactionHash;
              row.chainState = e.eventName === "ChannelClosed" ? "closed" : "refunded";
              if (row.status !== "CUT OFF") row.status = "settled";
              if (e.eventName === "ChannelClosed") {
                row.settledPaid = e.args.paidToProvider.toString();
                row.settledRefund = e.args.refundedToUser.toString();
              }
            }
            provider.openChannels--;
            provider.closedChannels++;
          }
        }
        from = to + 1n;
      }
      if (provider.address) {
        const addr = provider.address as Address;
        provider.earned = (await client.readContract({ address: getAddress(deployment.token), abi: erc20Abi, functionName: "balanceOf", args: [addr] })).toString();
        provider.nativeWei = (await client.getBalance({ address: addr })).toString();
      }
    } catch (err) {
      console.error(`[panel] chain: ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(2000);
  }
}

void watchChain();
