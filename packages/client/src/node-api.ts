// Talking to a node: GET /v1/info and POST /v1/session over HTTPS, then /v1/receipt and /v1/goodbye
// through the tunnel. Every answer is schema-checked, and checked against the pin before it is used.
import { Resolver } from "node:dns/promises";
import { type Hex, isAddressEqual } from "viem";
import {
  type Deployment,
  type InfoResponse,
  type SessionResponse,
  errorResponse,
  goodbyeResponse,
  infoResponse,
  receiptResponse,
  sessionResponse,
} from "@payguard/protocol";
import { type z } from "zod";
import { type PinnedNode } from "./nodes.ts";

export class NodeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

async function call<T extends z.ZodType>(url: string, schema: T, body?: unknown, timeoutMs = 10_000): Promise<z.infer<T>> {
  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  const json: unknown = await res.json().catch(() => undefined);
  if (!res.ok) {
    const err = errorResponse.safeParse(json);
    throw err.success ? new NodeError(err.data.error, err.data.message) : new NodeError("http", `HTTP ${res.status}`);
  }
  return schema.parse(json);
}

export function getInfo(nodeUrl: string): Promise<InfoResponse> {
  return call(`${nodeUrl}/v1/info`, infoResponse);
}

/** Everything in /v1/info that must match before the client signs a permit. Empty means fine. */
export function checkInfo(info: InfoResponse, pin: PinnedNode, d: Deployment, maxPricePerMB: bigint): string[] {
  const problems: string[] = [];
  if (info.chainId !== d.chainId) problems.push(`node is on chain ${info.chainId}, expected ${d.chainId}`);
  if (!isAddressEqual(info.vault, d.vault)) problems.push(`node uses vault ${info.vault}, expected ${d.vault}`);
  if (!isAddressEqual(info.token.address, d.token)) problems.push(`node uses token ${info.token.address}, expected ${d.token}`);
  if (!isAddressEqual(info.provider, pin.provider)) problems.push(`node provider is ${info.provider}, pinned ${pin.provider}`);
  if (info.pricePerMB > maxPricePerMB) problems.push(`price ${info.pricePerMB}/MB is above your maximum ${maxPricePerMB}/MB`);
  return problems;
}

export type SessionBody = { channelId: bigint; wgPublicKey: string; issuedAt: number; signature: Hex };

export function openSession(nodeUrl: string, body: SessionBody): Promise<SessionResponse> {
  return call(`${nodeUrl}/v1/session`, sessionResponse, body);
}

/**
 * The handshake answer must carry the pinned WireGuard key: otherwise someone between us and the
 * node (or a swapped node) would be offering its own tunnel. The receipt URL must be inside it.
 */
export function checkSession(s: SessionResponse, pin: PinnedNode, pricePerMB: bigint): string[] {
  const problems: string[] = [];
  if (s.serverPublicKey !== pin.wgPublicKey) problems.push(`node WireGuard key ${s.serverPublicKey} is not the pinned ${pin.wgPublicKey}`);
  if (s.pricePerMB !== pricePerMB) problems.push(`session price ${s.pricePerMB}/MB differs from the advertised ${pricePerMB}/MB`);
  const url = new URL(s.receiptUrl);
  if (url.protocol !== "http:" || !/^10\.8\.\d{1,3}\.\d{1,3}$/.test(url.hostname)) {
    problems.push(`receipt URL ${s.receiptUrl} is not inside the tunnel`);
  }
  return problems;
}

export function sendReceipt(receiptUrl: string, channelId: bigint, cumulativeAmount: bigint, signature: Hex) {
  return call(receiptUrl, receiptResponse, { channelId, cumulativeAmount, signature }, 5_000);
}

export function sayGoodbye(receiptUrl: string) {
  return call(new URL("/v1/goodbye", receiptUrl).toString(), goodbyeResponse, {}, 5_000);
}

/**
 * Where traffic leaves, measured without DNS: Cloudflare's trace page on IP literals reports the
 * address it sees. DNS is checked separately, straight against the tunnel's resolver.
 */
export async function exitCheck(dnsServer: string): Promise<{ ipv4: string | undefined; ipv6: string | undefined; dns: boolean }> {
  const trace = async (url: string) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(6_000) });
      return /^ip=(.+)$/m.exec(await res.text())?.[1]?.trim();
    } catch {
      return undefined;
    }
  };
  const dns = async () => {
    const resolver = new Resolver({ timeout: 4_000, tries: 1 });
    resolver.setServers([dnsServer]);
    try {
      return (await resolver.resolve4("example.com")).length > 0;
    } catch {
      return false;
    }
  };
  const [ipv4, ipv6, dnsOk] = await Promise.all([trace("https://1.1.1.1/cdn-cgi/trace"), trace("https://[2606:4700:4700::1111]/cdn-cgi/trace"), dns()]);
  return { ipv4, ipv6, dns: dnsOk };
}
