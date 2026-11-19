// The daemon's only contact with WireGuard: `wg show` to read, `wg set` to add and remove peers.
// Commands run with execFile (no shell) and every argument is validated first, so nothing a client
// sends can turn into a command-line option or a shell expression.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isWgKey } from "@payguard/protocol";
import { type Counters } from "./meter.ts";

export interface WireGuard {
  publicKey(): Promise<string>;
  /** Peer public key (base64) → bytes received and sent, as `wg show <if> transfer` reports them. */
  transfer(): Promise<Map<string, Counters>>;
  peers(): Promise<Set<string>>;
  /** Adds the peer, or updates its allowed IP if it exists. Existing counters are kept. */
  addPeer(publicKey: string, tunnelIp: string): Promise<void>;
  removePeer(publicKey: string): Promise<void>;
}

export type Runner = (file: string, args: readonly string[]) => Promise<string>;

const execFileAsync = promisify(execFile);

export const execRunner: Runner = async (file, args) => (await execFileAsync(file, args, { timeout: 5000 })).stdout;

const TUNNEL_IP = /^10\.8\.(\d{1,3})\.(\d{1,3})$/;

export class WgCli implements WireGuard {
  private readonly iface: string;
  private readonly run: Runner;

  constructor(iface: string, run: Runner = execRunner) {
    if (!/^[A-Za-z0-9_.-]{1,15}$/.test(iface)) throw new Error(`invalid interface name ${iface}`);
    this.iface = iface;
    this.run = run;
  }

  async publicKey(): Promise<string> {
    const key = (await this.run("wg", ["show", this.iface, "public-key"])).trim();
    if (!isWgKey(key)) throw new Error(`unexpected server public key ${JSON.stringify(key)}`);
    return key;
  }

  async transfer(): Promise<Map<string, Counters>> {
    return parseTransfer(await this.run("wg", ["show", this.iface, "transfer"]));
  }

  async peers(): Promise<Set<string>> {
    const out = await this.run("wg", ["show", this.iface, "peers"]);
    return new Set(out.split("\n").map((l) => l.trim()).filter((l) => l.length > 0));
  }

  async addPeer(publicKey: string, tunnelIp: string): Promise<void> {
    assertKey(publicKey);
    const m = TUNNEL_IP.exec(tunnelIp);
    if (!m || Number(m[1]) > 255 || Number(m[2]) > 255) throw new Error(`invalid tunnel address ${tunnelIp}`);
    await this.run("wg", ["set", this.iface, "peer", publicKey, "allowed-ips", `${tunnelIp}/32`]);
  }

  async removePeer(publicKey: string): Promise<void> {
    assertKey(publicKey);
    await this.run("wg", ["set", this.iface, "peer", publicKey, "remove"]);
  }
}

/** Parses `wg show <if> transfer`: one "<public key>\t<rx bytes>\t<tx bytes>" line per peer. */
export function parseTransfer(stdout: string): Map<string, Counters> {
  const result = new Map<string, Counters>();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const [key, rx, tx, ...rest] = line.trim().split("\t");
    if (key === undefined || !isWgKey(key) || !/^\d+$/.test(rx ?? "") || !/^\d+$/.test(tx ?? "") || rest.length > 0) {
      throw new Error(`unexpected wg transfer line ${JSON.stringify(line)}`);
    }
    result.set(key, { rx: BigInt(rx!), tx: BigInt(tx!) });
  }
  return result;
}

function assertKey(key: string): void {
  if (!isWgKey(key)) throw new Error("invalid WireGuard public key");
}
