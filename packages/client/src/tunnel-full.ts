// Whole-machine tunnel (--full-tunnel): wg-quick via sudo takes over routes (IPv4 and IPv6) and DNS.
// It protects every app, but it competes with other VPNs and system proxies for the same settings.
import { Resolver } from "node:dns/promises";
import { rmSync, writeFileSync } from "node:fs";
import { fetch } from "undici";
import { type ExitReport, type Tunnel } from "./tunnel.ts";
import { type IfCounters, billableUpperBound, sinceBaseline } from "./usage.ts";
import { type TunnelConfig, readCounters, renderConfig, wgQuick } from "./wireguard.ts";

export class FullTunnel implements Tunnel {
  readonly dispatcher = undefined;
  readonly utun: string;
  private readonly confPath: string;
  private readonly baseline: IfCounters;
  private readonly t0 = Date.now();
  private readonly endpointIp: string;
  private readonly dns: string;

  private constructor(utun: string, confPath: string, baseline: IfCounters, c: TunnelConfig) {
    this.utun = utun;
    this.confPath = confPath;
    this.baseline = baseline;
    this.endpointIp = c.endpoint.split(":")[0]!;
    this.dns = c.dns[0]!;
  }

  static async start(c: TunnelConfig, confPath: string): Promise<FullTunnel> {
    writeFileSync(confPath, renderConfig(c), { mode: 0o600 });
    const utun = await wgQuick("up", confPath);
    // The tunnel is brand new: whatever its counters show now is not ours (macOS reuses utun interfaces).
    return new FullTunnel(utun, confPath, await readCounters(utun), c);
  }

  async used(): Promise<bigint> {
    return billableUpperBound(sinceBaseline(await readCounters(this.utun), this.baseline), (Date.now() - this.t0) / 1000);
  }

  /** Where traffic leaves, without DNS (Cloudflare's trace on IP literals), plus DNS and IPv6. */
  async exitCheck(): Promise<ExitReport> {
    const trace = async (url: string) => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(6_000) });
        return /^ip=(.+)$/m.exec(await res.text())?.[1]?.trim();
      } catch {
        return undefined;
      }
    };
    const dnsOk = async () => {
      const resolver = new Resolver({ timeout: 4_000, tries: 1 });
      resolver.setServers([this.dns]);
      try {
        return (await resolver.resolve4("example.com")).length > 0;
      } catch {
        return false;
      }
    };
    const [ipv4, ipv6, dns] = await Promise.all([trace("https://1.1.1.1/cdn-cgi/trace"), trace("https://[2606:4700:4700::1111]/cdn-cgi/trace"), dnsOk()]);
    const line = `exit IPv4 ${ipv4 ?? "unreachable"}${ipv4 === this.endpointIp ? " (the node)" : ""}  │  DNS via ${this.dns} ${dns ? "ok" : "FAILED"}  │  IPv6 ${ipv6 ? `REACHABLE as ${ipv6}` : "blocked"}`;
    if (ipv6) return { line, problem: "IPv6 leaks around the tunnel" };
    if (ipv4 !== this.endpointIp) {
      return { line, problem: ipv4 ? `traffic leaves from ${ipv4}, not the node` : "nothing gets out through the tunnel; run scripts/diag-exit.sh --full (docs/DEPLOY.md: Troubleshooting)" };
    }
    if (!dns) return { line, problem: `DNS through the tunnel (${this.dns}) does not answer` };
    return { line };
  }

  async down(): Promise<void> {
    try {
      await wgQuick("down", this.confPath);
    } finally {
      rmSync(this.confPath, { force: true });
    }
  }
}
