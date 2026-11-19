// Two small HTTP servers on node:http, no framework:
//   public  (127.0.0.1:7000, behind Caddy/TLS): GET /v1/info, POST /v1/session
//   receipt (10.8.0.1:7001, inside the tunnel): POST /v1/receipt and /v1/goodbye, identified by the tunnel address
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type ErrorResponseWire, goodbyeRequest, receiptRequest, sessionRequest } from "@payguard/protocol";
import { z } from "zod";
import { type Logger } from "./log.ts";
import { type Service, ServiceError } from "./service.ts";

const MAX_BODY_BYTES = 8 * 1024;

export type HttpLimits = { sessionRatePerMin: number; receiptRatePerSec: number };

export function publicServer(service: Service, limits: HttpLimits, log: Logger): Server {
  const bucket = new RateLimiter(limits.sessionRatePerMin / 60, Math.max(5, Math.ceil(limits.sessionRatePerMin / 6)));
  return serve(log, async (req) => {
    if (!bucket.take(clientIp(req))) throw new ServiceError("rate_limited", "slow down");
    if (req.method === "GET" && req.url === "/v1/info") return service.info();
    if (req.method === "POST" && req.url === "/v1/session") return service.session(sessionRequest.parse(await readJson(req)));
    return undefined;
  });
}

export function receiptServer(service: Service, limits: HttpLimits, log: Logger): Server {
  const bucket = new RateLimiter(limits.receiptRatePerSec, limits.receiptRatePerSec * 2);
  return serve(log, async (req) => {
    // Never trust forwarding headers here: the peer's own tunnel address is its identity.
    const ip = stripV4Mapped(req.socket.remoteAddress ?? "");
    if (!bucket.take(ip)) throw new ServiceError("rate_limited", "slow down");
    if (req.method === "POST" && req.url === "/v1/receipt") return service.receipt(ip, receiptRequest.parse(await readJson(req)));
    if (req.method === "POST" && req.url === "/v1/goodbye") {
      goodbyeRequest.parse(await readJson(req));
      return service.goodbye(ip);
    }
    return undefined;
  });
}

type Handler = (req: IncomingMessage) => Promise<unknown | undefined>;

function serve(log: Logger, handler: Handler): Server {
  const server = createServer(async (req, res) => {
    try {
      const body = await handler(req);
      if (body === undefined) return send(res, 404, error("bad_request", "no such endpoint"));
      send(res, 200, body);
    } catch (err) {
      if (err instanceof ServiceError) return send(res, err.status, error(err.code, err.message));
      if (err instanceof z.ZodError) return send(res, 400, error("bad_request", z.prettifyError(err)));
      if (err instanceof BodyError) return send(res, err.status, error("bad_request", err.message));
      log.error("request failed", { url: req.url, err: String(err) });
      send(res, 500, error("internal", "internal error"));
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 1000;
  return server;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(json),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(json);
}

function error(code: ErrorResponseWire["error"], message: string): ErrorResponseWire {
  return { error: code, message };
}

class BodyError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new BodyError(415, "expected application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BodyError(400, "body is not JSON");
  }
}

/** Behind Caddy on loopback, the client is the last X-Forwarded-For entry; otherwise the socket peer. */
export function clientIp(req: IncomingMessage): string {
  const peer = stripV4Mapped(req.socket.remoteAddress ?? "");
  const forwarded = req.headers["x-forwarded-for"];
  if ((peer === "127.0.0.1" || peer === "::1") && typeof forwarded === "string") {
    const last = forwarded.split(",").pop()?.trim();
    if (last) return last;
  }
  return peer;
}

function stripV4Mapped(ip: string): string {
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

/** Token bucket per key. */
export class RateLimiter {
  private readonly perSec: number;
  private readonly burst: number;
  private readonly clock: () => number;
  private readonly buckets = new Map<string, { tokens: number; atMs: number }>();

  constructor(perSec: number, burst: number, clock: () => number = Date.now) {
    this.perSec = perSec;
    this.burst = burst;
    this.clock = clock;
  }

  take(key: string): boolean {
    const now = this.clock();
    const b = this.buckets.get(key) ?? { tokens: this.burst, atMs: now };
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.atMs) / 1000) * this.perSec);
    b.atMs = now;
    if (this.buckets.size > 10_000) this.prune(now);
    if (b.tokens < 1) {
      this.buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
    return true;
  }

  /** Drops buckets that have refilled completely; they behave exactly like a new one. */
  private prune(now: number): void {
    for (const [key, b] of this.buckets) {
      if (b.tokens + ((now - b.atMs) / 1000) * this.perSec >= this.burst) this.buckets.delete(key);
    }
  }
}
