// App-level tunnel (the default): wireproxy runs WireGuard in userspace and offers SOCKS5 and HTTP
// proxies on 127.0.0.1. Routes, DNS and system proxy settings are never touched and no root is needed,
// so other VPNs and DPI-bypass proxies keep working. Only apps pointed at the proxy go through the
// node, and only their traffic is billed.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ProxyAgent, fetch } from "undici";
import { isWgKey } from "@payguard/protocol";
import { type ExitReport, type Tunnel } from "./tunnel.ts";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------- the pinned wireproxy release

/**
 * github.com/windtf/wireproxy (ISC), pinned. The hashes were computed from the downloaded release
 * files and match its checksums.txt; they live here so that a changed or replaced download is refused.
 */
export const WIREPROXY = {
  version: "1.1.3",
  url: (arch: "arm64" | "amd64") => `https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_darwin_${arch}.tar.gz`,
  sha256: {
    arm64: "28d34342c48c309b628d9c06ab4efc05b82fba49821f360605c02139c02547a5",
    amd64: "5d89742a0f381d9508d3ad828a0d300dceee24fa49015427eaff42a23f7a50bd",
  },
} as const;

export const WIREPROXY_BIN = process.env.PAYGUARD_WIREPROXY ?? join(homedir(), ".payguard", "bin", "wireproxy");

/** Downloads the pinned wireproxy for this Mac, checks its sha256 and installs it to `dest`. */
export async function installWireproxy(dest = WIREPROXY_BIN, source?: { url: string; sha256: string }): Promise<void> {
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : undefined;
  if (!source && (process.platform !== "darwin" || !arch)) throw new Error("payguard setup supports macOS on arm64 or x86_64");
  const { url, sha256 } = source ?? { url: WIREPROXY.url(arch!), sha256: WIREPROXY.sha256[arch!] };

  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  const archive = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(archive).digest("hex");
  if (got !== sha256) throw new Error(`refusing the download: sha256 ${got} is not the pinned ${sha256}`);

  const work = mkdtempSync(join(tmpdir(), "payguard-wireproxy-"));
  try {
    writeFileSync(join(work, "wireproxy.tar.gz"), archive);
    await execFileAsync("tar", ["-xzf", join(work, "wireproxy.tar.gz"), "-C", work, "wireproxy"]);
    mkdirSync(join(dest, ".."), { recursive: true, mode: 0o700 });
    copyFileSync(join(work, "wireproxy"), dest);
    chmodSync(dest, 0o755);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  await assertWireproxy(dest);
}

export async function assertWireproxy(bin = WIREPROXY_BIN): Promise<void> {
  if (!existsSync(bin)) throw new Error(`wireproxy is not installed; run: payguard setup`);
  const { stdout } = await execFileAsync(bin, ["--version"], { timeout: 5000 });
  if (!stdout.includes(`version ${WIREPROXY.version}`)) throw new Error(`${bin} is not wireproxy ${WIREPROXY.version}; run: payguard setup`);
}

// ---------------------------------------------------------------- config

/** The proxies only ever listen here. It is not a parameter, so no caller can open them to the LAN. */
export const PROXY_HOST = "127.0.0.1";

export type ProxyConfig = {
  privateKey: string;
  /** Our tunnel address from the handshake, e.g. 10.8.0.2. */
  address: string;
  serverPublicKey: string;
  endpoint: string;
  dns: string;
  socksPort: number;
  httpPort: number;
  username: string;
  password: string;
};

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const CREDENTIAL = /^[A-Za-z0-9]{2,64}$/;

/** A random per-session login, so other local processes and web pages cannot spend the budget. */
export function newCredentials(): { username: string; password: string } {
  return { username: "pg", password: randomBytes(16).toString("hex") };
}

/** Renders the wireproxy config. Every value is validated, so nothing can add lines or sections. */
export function renderProxyConfig(c: ProxyConfig): string {
  if (!isWgKey(c.privateKey) || !isWgKey(c.serverPublicKey)) throw new Error("invalid WireGuard key");
  const m = /^10\.8\.(\d{1,3})\.(\d{1,3})$/.exec(c.address);
  if (!m || Number(m[1]) > 255 || Number(m[2]) > 255) throw new Error(`invalid tunnel address ${c.address}`);
  const [host, port] = c.endpoint.split(":");
  if (!host || !IPV4.test(host) || !port || !/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error(`invalid endpoint ${c.endpoint}`);
  if (!IPV4.test(c.dns)) throw new Error(`invalid DNS server ${c.dns}`);
  for (const p of [c.socksPort, c.httpPort]) if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error(`invalid port ${p} (use 1024-65535)`);
  if (c.socksPort === c.httpPort) throw new Error("the SOCKS5 and HTTP ports must differ");
  if (!CREDENTIAL.test(c.username) || !CREDENTIAL.test(c.password)) throw new Error("invalid proxy credentials");
  return [
    "# PayGuard app-level tunnel. Written by payguard, read once by wireproxy at start, then deleted.",
    "[Interface]",
    `PrivateKey = ${c.privateKey}`,
    `Address = ${c.address}/32`,
    `DNS = ${c.dns}`,
    "MTU = 1420",
    "",
    "[Peer]",
    `PublicKey = ${c.serverPublicKey}`,
    `Endpoint = ${c.endpoint}`,
    "PersistentKeepalive = 25",
    "",
    "[Socks5]",
    `BindAddress = ${PROXY_HOST}:${c.socksPort}`,
    `Username = ${c.username}`,
    `Password = ${c.password}`,
    "",
    "[http]",
    `BindAddress = ${PROXY_HOST}:${c.httpPort}`,
    `Username = ${c.username}`,
    `Password = ${c.password}`,
    "",
  ].join("\n");
}

// ---------------------------------------------------------------- metrics

export type WgMetrics = { rx: bigint; tx: bigint; lastHandshakeSec: number };

/**
 * Parses wireproxy's /metrics: WireGuard's UAPI dump ("key=value" lines, private keys redacted).
 * rx_bytes/tx_bytes are the encrypted bytes, the same quantity the node bills from its side.
 */
export function parseMetrics(text: string): WgMetrics {
  let rx = 0n;
  let tx = 0n;
  let lastHandshakeSec = 0;
  let peers = 0;
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1).trim();
    if (key === "public_key") peers++;
    else if (key === "rx_bytes" && /^\d+$/.test(value)) rx += BigInt(value);
    else if (key === "tx_bytes" && /^\d+$/.test(value)) tx += BigInt(value);
    else if (key === "last_handshake_time_sec" && /^\d+$/.test(value)) lastHandshakeSec = Math.max(lastHandshakeSec, Number(value));
  }
  if (peers === 0) throw new Error("wireproxy metrics list no peer");
  return { rx, tx, lastHandshakeSec };
}

// ---------------------------------------------------------------- the running proxy

/** Fails with a clear message if something already listens on the port. */
export function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", () => reject(new Error(`127.0.0.1:${port} is in use; pick another with --socks-port/--http-port`)));
    probe.listen(port, PROXY_HOST, () => probe.close(() => resolve()));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, PROXY_HOST, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

export class ProxyTunnel implements Tunnel {
  readonly dispatcher: ProxyAgent;
  readonly socksUrl: string;
  readonly httpUrl: string;
  private readonly child: ChildProcess;
  private readonly metricsUrl: string;
  private readonly baseline: bigint;
  private readonly endpointIp: string;
  private exited: string | undefined;

  private constructor(child: ChildProcess, metricsUrl: string, baseline: bigint, c: ProxyConfig) {
    this.child = child;
    this.metricsUrl = metricsUrl;
    this.baseline = baseline;
    this.endpointIp = c.endpoint.split(":")[0]!;
    const auth = `${c.username}:${c.password}`;
    this.socksUrl = `socks5h://${auth}@${PROXY_HOST}:${c.socksPort}`;
    this.httpUrl = `http://${auth}@${PROXY_HOST}:${c.httpPort}`;
    this.dispatcher = new ProxyAgent({
      uri: `http://${PROXY_HOST}:${c.httpPort}`,
      token: `Basic ${Buffer.from(auth).toString("base64")}`,
      // wireproxy's HTTP proxy only speaks CONNECT; the receipt endpoint is plain http://10.8.0.1.
      proxyTunnel: true,
    });
    child.once("exit", (code, signal) => (this.exited = `wireproxy exited (${signal ?? code})`));
  }

  /**
   * Starts wireproxy and waits for the WireGuard handshake. The config (with the private key) is on
   * disk only until wireproxy has read it.
   */
  static async start(c: ProxyConfig, confPath: string, bin = WIREPROXY_BIN, timeoutMs = 15_000): Promise<ProxyTunnel> {
    await Promise.all([assertPortFree(c.socksPort), assertPortFree(c.httpPort)]);
    const infoPort = await freePort();
    writeFileSync(confPath, renderProxyConfig(c), { mode: 0o600 });
    const child = spawn(bin, ["-s", "-c", confPath, "-i", `${PROXY_HOST}:${infoPort}`], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr += d));
    const metricsUrl = `http://${PROXY_HOST}:${infoPort}/metrics`;
    const deadline = Date.now() + timeoutMs;
    try {
      for (;;) {
        if (child.exitCode !== null) throw new Error(`wireproxy stopped: ${stderr.trim() || `exit ${child.exitCode}`}`);
        const m = await readMetrics(metricsUrl).catch(() => undefined);
        if (m && m.lastHandshakeSec > 0) {
          rmSync(confPath, { force: true });
          return new ProxyTunnel(child, metricsUrl, m.rx + m.tx, c);
        }
        if (Date.now() > deadline) throw new Error("no WireGuard handshake with the node within 15 s (is UDP to the endpoint blocked?)");
        await new Promise((r) => setTimeout(r, 250));
      }
    } catch (err) {
      child.kill("SIGTERM");
      rmSync(confPath, { force: true });
      throw err;
    }
  }

  async used(): Promise<bigint> {
    if (this.exited) throw new Error(this.exited);
    const m = await readMetrics(this.metricsUrl);
    return m.rx + m.tx - this.baseline;
  }

  /** Through the proxy: the exit IP (no DNS), a name lookup inside the tunnel, and IPv6. */
  async exitCheck(): Promise<ExitReport> {
    const trace = async (url: string) => {
      try {
        const res = await fetch(url, { dispatcher: this.dispatcher, signal: AbortSignal.timeout(8_000) });
        return /^ip=(.+)$/m.exec(await res.text())?.[1]?.trim();
      } catch {
        return undefined;
      }
    };
    // The offline demo has no internet: its corpus server answers /cdn-cgi/trace in the same format.
    const custom = process.env.PAYGUARD_EXIT_URL;
    if (custom) {
      const ip = await trace(custom);
      const line = `proxy exit ${ip ?? "unreachable"}${ip === this.endpointIp ? " (the node)" : ""}  │  checked with ${custom}`;
      return ip === this.endpointIp ? { line } : { line, problem: ip ? `proxied traffic leaves from ${ip}, not the node` : "nothing gets out through the proxy" };
    }
    const [ipv4, byName, ipv6] = await Promise.all([
      trace("https://1.1.1.1/cdn-cgi/trace"),
      trace("https://cloudflare.com/cdn-cgi/trace"),
      trace("https://[2606:4700:4700::1111]/cdn-cgi/trace"),
    ]);
    const line = `proxy exit ${ipv4 ?? "unreachable"}${ipv4 === this.endpointIp ? " (the node)" : ""}  │  names via tunnel DNS ${byName ? "ok" : "FAILED"}  │  IPv6 ${ipv6 ? `reachable as ${ipv6}` : "not carried"}`;
    if (ipv4 !== this.endpointIp) return { line, problem: ipv4 ? `proxied traffic leaves from ${ipv4}, not the node` : "nothing gets out through the proxy" };
    if (!byName) return { line, problem: "name lookups through the tunnel fail" };
    return { line };
  }

  /** Environment for a child process that should use the tunnel (payguard run, or copy-paste). */
  proxyEnv(): Record<string, string> {
    return {
      HTTPS_PROXY: this.httpUrl,
      https_proxy: this.httpUrl,
      HTTP_PROXY: this.httpUrl,
      http_proxy: this.httpUrl,
      ALL_PROXY: this.socksUrl,
      all_proxy: this.socksUrl,
      // Local services (the status endpoint, a local LLM) stay off the meter.
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
    };
  }

  async down(): Promise<void> {
    await this.dispatcher.close().catch(() => undefined);
    if (this.child.exitCode !== null || this.exited) return;
    const gone = new Promise<void>((r) => this.child.once("exit", () => r()));
    this.child.kill("SIGTERM");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 3000);
    await gone;
    clearTimeout(timer);
  }
}

async function readMetrics(url: string): Promise<WgMetrics> {
  const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
  if (!res.ok) throw new Error(`metrics: HTTP ${res.status}`);
  return parseMetrics(await res.text());
}
