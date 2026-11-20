// The client's WireGuard side on macOS: keys, the wg-quick config, bringing the tunnel up and down,
// and reading its counters. wg-quick needs root, so it runs through sudo; nothing else does.
import { execFile, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { isWgKey } from "@payguard/protocol";
import { type IfCounters, parseNetstat } from "./usage.ts";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------- keys (X25519, no `wg genkey` needed)

const b64FromUrl = (s: string) => Buffer.from(s, "base64url").toString("base64");

export function generateWgKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return {
    privateKey: b64FromUrl(privateKey.export({ format: "jwk" }).d!),
    publicKey: b64FromUrl(publicKey.export({ format: "jwk" }).x!),
  };
}

// PKCS#8 header for a raw X25519 private key (RFC 8410).
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export function wgPublicKeyOf(privateKey: string): string {
  const raw = Buffer.from(privateKey, "base64");
  if (raw.length !== 32) throw new Error("expected a 32-byte private key");
  const key = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
  return b64FromUrl(createPublicKey(key).export({ format: "jwk" }).x!);
}

// ---------------------------------------------------------------- config

export type TunnelConfig = {
  channelId: bigint;
  privateKey: string;
  /** Our tunnel address from the handshake, e.g. 10.8.0.2. */
  address: string;
  serverPublicKey: string;
  endpoint: string;
  dns: readonly string[];
};

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Renders the wg-quick config. Every value is validated, and no PreUp/PostUp lines are ever written,
 * so nothing a node sends can become a command that runs as root.
 */
export function renderConfig(c: TunnelConfig): string {
  if (!isWgKey(c.privateKey) || !isWgKey(c.serverPublicKey)) throw new Error("invalid WireGuard key");
  const m = /^10\.8\.(\d{1,3})\.(\d{1,3})$/.exec(c.address);
  if (!m || Number(m[1]) > 255 || Number(m[2]) > 255) throw new Error(`invalid tunnel address ${c.address}`);
  const [host, port] = c.endpoint.split(":");
  if (!host || !IPV4.test(host) || !port || !/^\d{1,5}$/.test(port) || Number(port) > 65535) {
    throw new Error(`invalid endpoint ${c.endpoint}`);
  }
  if (c.dns.length === 0 || !c.dns.every((d) => IPV4.test(d))) throw new Error("invalid DNS servers");
  // A unique-local IPv6 address lets wg-quick install the ::/0 routes reliably. The node carries no
  // IPv6, so IPv6 traffic is captured by the tunnel and dropped there instead of leaking around it.
  const ula = `fd70:6775:6172:64::${Number(m[1]).toString(16)}:${Number(m[2]).toString(16)}`;
  return [
    `# PayGuard tunnel for channel ${c.channelId}. Written by payguard and removed on disconnect.`,
    "[Interface]",
    `PrivateKey = ${c.privateKey}`,
    `Address = ${c.address}/32, ${ula}/128`,
    `DNS = ${c.dns.join(", ")}`,
    "MTU = 1420",
    "",
    "[Peer]",
    `PublicKey = ${c.serverPublicKey}`,
    `Endpoint = ${c.endpoint}`,
    "AllowedIPs = 0.0.0.0/0, ::/0",
    "PersistentKeepalive = 25",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------- wg-quick (root, via sudo)

/** Finds a program on PATH, or undefined. */
export function which(program: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, program);
    if (dir && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Runs `sudo wg-quick up|down <conf>`. sudo asks for the password on the terminal itself.
 * wg-quick and the wg/wireguard-go it calls come from Homebrew, so the user's PATH is passed on.
 * Returns the utun interface name on `up`.
 */
export async function wgQuick(action: "up" | "down", confPath: string): Promise<string> {
  const bin = which("wg-quick");
  if (!bin) throw new Error("wg-quick not found: brew install wireguard-tools");
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn("sudo", ["env", `PATH=${process.env.PATH ?? ""}`, bin, action, confPath], {
      stdio: ["inherit", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`wg-quick ${action} failed (${code}):\n${out}`))));
  });
  if (action === "down") return "";
  const name = confPath.split("/").pop()!.replace(/\.conf$/, "");
  const iface = /Interface for \S+ is (utun\d+)/.exec(output)?.[1] ?? readNameFile(name);
  if (!iface) throw new Error(`could not tell which utun wg-quick created:\n${output}`);
  return iface;
}

function readNameFile(name: string): string | undefined {
  try {
    return readFileSync(`/var/run/wireguard/${name}.name`, "utf8").trim().match(/^utun\d+$/)?.[0];
  } catch {
    return undefined;
  }
}

/** The tunnel's inner traffic counters; readable without root. */
export async function readCounters(iface: string): Promise<IfCounters> {
  if (!/^utun\d+$/.test(iface)) throw new Error(`invalid interface ${iface}`);
  const { stdout } = await execFileAsync("netstat", ["-I", iface, "-b", "-n"], { timeout: 5000 });
  return parseNetstat(stdout, iface);
}

/** Other VPNs macOS reports as connected (Tailscale, Proton VPN, ...). They can fight over routes and DNS. */
export async function connectedVpns(): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("scutil", ["--nc", "list"], { timeout: 5000 });
    return stdout.split("\n").filter((l) => l.includes("(Connected)")).map((l) => /"([^"]+)"/.exec(l)?.[1] ?? l.trim());
  } catch {
    return [];
  }
}
