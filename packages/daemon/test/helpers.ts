import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Counters } from "../src/meter.ts";
import { type WireGuard } from "../src/wg.ts";

/** A Foundry binary from PATH or ~/.foundry/bin, or undefined when Foundry is not installed. */
export function foundryBin(name: "anvil" | "cast"): string | undefined {
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return name;
  } catch {
    const fallback = join(homedir(), ".foundry", "bin", name);
    return existsSync(fallback) ? fallback : undefined;
  }
}

/** Starts anvil (Shanghai, like Aevum) on a free port and waits until it answers. */
export async function startAnvil(bin: string): Promise<{ rpcUrl: string; proc: ChildProcess }> {
  const port = 20_000 + Math.floor(Math.random() * 30_000);
  const proc = spawn(bin, ["--hardfork", "shanghai", "--port", String(port), "--silent"], { stdio: "ignore" });
  const rpcUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) return { rpcUrl, proc };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error("anvil did not start");
}

/** In-memory wg0: peers with counters the test can drive. */
export class FakeWireGuard implements WireGuard {
  readonly serverKey: string;
  readonly table = new Map<string, { ip: string } & Counters>();

  constructor(serverKey: string) {
    this.serverKey = serverKey;
  }

  async publicKey() {
    return this.serverKey;
  }
  async transfer() {
    return new Map([...this.table].map(([k, p]) => [k, { rx: p.rx, tx: p.tx }]));
  }
  async peers() {
    return new Set(this.table.keys());
  }
  async addPeer(key: string, ip: string) {
    const peer = this.table.get(key);
    if (peer) peer.ip = ip;
    else this.table.set(key, { ip, rx: 0n, tx: 0n });
  }
  async removePeer(key: string) {
    this.table.delete(key);
  }

  /** The peer moves `bytes` through the tunnel, half each way. */
  use(key: string, bytes: bigint) {
    const peer = this.table.get(key);
    if (!peer) throw new Error("peer not in wg0");
    peer.rx += bytes / 2n;
    peer.tx += bytes - bytes / 2n;
  }
}
