// What every demo container shares: the address plan of the compose network, the files the setup
// and the provider write to the shared volume, and the agent roster.
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

/**
 * The compose network is 198.18.0.0/24 (RFC 2544 benchmarking space). It is not one of the private
 * ranges the node's firewall drops for tunnel traffic, so the offline corpus server is reachable
 * through the tunnel exactly like a public site would be.
 */
export const IP = {
  provider: "198.18.0.2",
  chain: "198.18.0.3",
  setup: "198.18.0.4",
  panel: "198.18.0.5",
  library: "198.18.0.20",
} as const;

export const NODE_URL = `http://${IP.provider}:7000`;
export const PANEL_REPORT_URL = `http://${IP.panel}:8080/report`;

export const SHARED = process.env.DEMO_SHARED ?? "/shared";
export const files = {
  deployment: `${SHARED}/deployment.json`,
  node: `${SHARED}/node.json`,
  keys: `${SHARED}/keys`,
};

export const DEMO_PRICE_PER_MB = 10_000n; // 0.01 tUSD8: a demo price; real nodes set their own

export const roleSchema = z.enum(["honest", "forged", "nopay", "twokeys"]);
export type Role = z.infer<typeof roleSchema>;

export const rosterSchema = z.object({
  agents: z
    .array(
      z.strictObject({
        id: z.string().regex(/^agent-\d+$/),
        name: z.string().min(1).max(20),
        role: roleSchema,
        budget: z.string().regex(/^0\.\d{1,6}$/),
        paceMs: z.int().min(50).max(10_000),
        topics: z.array(z.string().regex(/^[A-Za-z0-9_().,-]+$/)).min(1),
      }),
    )
    .min(1),
});
export type Roster = z.infer<typeof rosterSchema>;
export type AgentSpec = Roster["agents"][number];

export function loadRoster(path = process.env.DEMO_ROSTER ?? "/app/demo/agents.json"): Roster {
  const roster = rosterSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  const ids = new Set(roster.agents.map((a) => a.id));
  if (ids.size !== roster.agents.length) throw new Error("duplicate agent ids");
  return roster;
}

export type DemoDeployment = {
  mode: "offline" | "testnet";
  chainId: number;
  rpcUrl: string;
  vault: string;
  token: string;
  deployBlock: string;
  permit: { name: string; version: string };
  explorer: string | null;
  sweepTo: string;
};

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Waits for a file another container writes (the deployment, the node's pin). */
export async function waitForFile(path: string, timeoutMs = 300_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await sleep(500);
  }
}

/** Where an agent's topics live: the offline corpus server, or Wikipedia on testnet. */
export function topicUrl(mode: DemoDeployment["mode"], topic: string): string {
  return mode === "offline" ? `http://${IP.library}/wiki/${topic}` : `https://en.wikipedia.org/wiki/${topic}`;
}

/**
 * The exit check, in both modes: the corpus server answers /cdn-cgi/trace like Cloudflare does and
 * sees the node's address. On testnet the node shares this machine's internet connection, so a public
 * trace would show the machine's address, not the node's.
 */
export function exitUrl(_mode: DemoDeployment["mode"]): string {
  return `http://${IP.library}/cdn-cgi/trace`;
}
