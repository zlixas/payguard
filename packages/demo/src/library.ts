// The offline demo's "internet": a corpus server with one page per topic, each a deterministic size
// between 60 and 400 KB, plus a /cdn-cgi/trace endpoint in Cloudflare's format that reports the
// caller's address, so agents can check that their traffic leaves through the node.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const WORDS = (
  "channel receipt signature deposit provider bandwidth tunnel packet credit settlement vault " +
  "protocol network latency throughput session key handshake meter cumulative budget agent " +
  "research proof contract token chain block expiry refund honest attacker policy rate limit"
).split(" ");

/** The same topic always gives the same page, so runs are comparable. */
export function page(topic: string): string {
  const seed = createHash("sha256").update(topic).digest();
  const size = 60_000 + (seed.readUInt32BE(0) % 340_000);
  const title = topic.replace(/_/g, " ");
  const parts: string[] = [`<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>`];
  let length = parts[0]!.length;
  let n = seed.readUInt32BE(4);
  while (length < size) {
    const words: string[] = [];
    for (let i = 0; i < 60; i++) {
      n = (n * 1103515245 + 12345) >>> 0;
      words.push(WORDS[n % WORDS.length]!);
    }
    const p = `<p>${title}: ${words.join(" ")}.</p>\n`;
    parts.push(p);
    length += p.length;
  }
  parts.push("</body></html>\n");
  return parts.join("");
}

export function startLibrary(port = 80) {
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://library");
    if (url.pathname === "/cdn-cgi/trace") {
      const ip = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      res.writeHead(200, { "content-type": "text/plain" }).end(`h=library\nip=${ip}\n`);
      return;
    }
    const m = /^\/wiki\/([A-Za-z0-9_().,-]+)$/.exec(url.pathname);
    if (req.method !== "GET" || !m) {
      res.writeHead(404).end();
      return;
    }
    const body = page(decodeURIComponent(m[1]!));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body) }).end(body);
  }).listen(port, "0.0.0.0", () => console.log(`[library] serving the offline corpus on :${port}`));
}

if (import.meta.main) startLibrary(Number(process.env.PORT ?? 80));
