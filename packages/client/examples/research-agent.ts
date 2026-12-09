#!/usr/bin/env node
// A small research agent that pays for its own bandwidth through PayGuard.
//
//   pnpm payguard run --node https://your-node.example --pin-file node-pin.json --budget 0.01 -- \
//     node packages/client/examples/research-agent.ts
//
// It reads a fixed list of topics through the standard HTTPS_PROXY that `payguard run` sets for it,
// prints one line per page (page, KB, tUSD8) using the live numbers at PAYGUARD_STATUS_URL, and
// keeps going round the list until payguard stops it with SIGTERM when the budget is used.
// Optional: with QWEN_URL set (any OpenAI-compatible API, e.g. http://localhost:11434/v1 for Ollama),
// it also writes a one-sentence summary of each page. QWEN_MODEL and QWEN_API_KEY are optional.
import { EnvHttpProxyAgent, fetch, setGlobalDispatcher } from "undici";

const TOPICS = (process.env.AGENT_URLS?.split(",") ?? [
  "Payment_channel",
  "WireGuard",
  "Micropayment",
  "Lightning_Network",
  "Post-quantum_cryptography",
  "Elliptic-curve_cryptography",
  "Virtual_private_network",
  "Zero-knowledge_proof",
  "Byzantine_fault",
  "Ethereum",
  "Bandwidth_(computing)",
  "Smart_contract",
]).map((t) => (t.startsWith("http") ? t : `https://en.wikipedia.org/wiki/${t}`));

// HTTPS_PROXY / ALL_PROXY / NO_PROXY from the environment: the same variables curl and most tools use.
setGlobalDispatcher(new EnvHttpProxyAgent({ proxyTunnel: true })); // CONNECT even for http:// (wireproxy speaks only CONNECT)

const statusUrl = process.env.PAYGUARD_STATUS_URL;
/** Pause between pages; the demo gives each agent its own pace. */
const PACE_MS = Number(process.env.AGENT_PACE_MS ?? 300);
const qwenUrl = process.env.QWEN_URL?.replace(/\/+$/, "");
const say = (s: string) => console.log(`[${process.env.AGENT_NAME ?? "agent"}] ${s}`);
const kb = (bytes: number | bigint) => `${(Number(bytes) / 1000).toFixed(1)} KB`;
const tusd8 = (base: bigint) => `${(Number(base) / 1e6).toFixed(6)} tUSD8`;

type Status = { usedBytes: string; paid: string; budget: string; budgetLeft: string; pricePerMB: string };

async function status(): Promise<Status | undefined> {
  if (!statusUrl) return undefined;
  try {
    const res = await fetch(statusUrl, { signal: AbortSignal.timeout(2000) });
    return ((await res.json()) as Status | null) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Text of an HTML page: no scripts, styles or tags, whitespace collapsed. */
function textOf(html: string): string {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function summarize(title: string, text: string): Promise<string> {
  const res = await fetch(`${qwenUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(process.env.QWEN_API_KEY ? { authorization: `Bearer ${process.env.QWEN_API_KEY}` } : {}) },
    body: JSON.stringify({
      model: process.env.QWEN_MODEL ?? "qwen2.5",
      messages: [
        { role: "system", content: "You write one-sentence research notes." },
        { role: "user", content: `Summarize "${title}" in one sentence:\n\n${text.slice(0, 4000)}` },
      ],
      max_tokens: 80,
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return json.choices?.[0]?.message?.content?.trim().replace(/\s+/g, " ") ?? "(empty answer)";
}

let pages = 0;
let downloaded = 0;
let stopping = false;

process.on("SIGTERM", () => {
  stopping = true;
  void status().then((s) => {
    console.log("");
    say(`*** SIGTERM from payguard after ${pages} pages, ${kb(downloaded)} downloaded${s ? `, ${tusd8(BigInt(s.paid))} paid of ${tusd8(BigInt(s.budget))}` : ""}. Stopping cleanly. ***`);
    process.exit(0);
  });
});

async function main() {
  const proxied = Boolean(process.env.HTTPS_PROXY ?? process.env.https_proxy);
  say(proxied ? "traffic goes through the HTTPS_PROXY that payguard set" : "warning: no HTTPS_PROXY set; traffic is not going through PayGuard");
  say(qwenUrl ? `summaries from ${qwenUrl} (${process.env.QWEN_MODEL ?? "qwen2.5"})` : "no QWEN_URL: skipping summaries");
  try {
    const exitUrl = process.env.AGENT_EXIT_URL ?? "https://1.1.1.1/cdn-cgi/trace";
    const trace = await (await fetch(exitUrl, { signal: AbortSignal.timeout(8000) })).text();
    say(`exit IP ${/^ip=(.+)$/m.exec(trace)?.[1] ?? "unknown"}`);
  } catch (err) {
    say(`exit check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  for (let round = 1; !stopping; round++) {
    for (const url of TOPICS) {
      if (stopping) return;
      const title = decodeURIComponent(url.split("/").pop() ?? url).replace(/_/g, " ");
      const before = await status();
      let bytes = 0;
      let text = "";
      try {
        const res = await fetch(url, { headers: { "user-agent": "PayGuardResearchAgent/0.1 (PayGuard demo)" }, signal: AbortSignal.timeout(20_000) });
        const html = await res.text();
        bytes = Buffer.byteLength(html);
        text = textOf(html);
      } catch (err) {
        say(`${title}: failed (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      pages++;
      downloaded += bytes;
      await new Promise((r) => setTimeout(r, 350)); // payguard's meter ticks every 250 ms
      const after = await status();
      const billed = before && after ? BigInt(after.usedBytes) - BigInt(before.usedBytes) : undefined;
      const cost = billed !== undefined && after ? (billed * BigInt(after.pricePerMB) + 999_999n) / 1_000_000n : undefined;
      say(
        [
          `#${String(pages).padStart(3)}`,
          title.padEnd(28),
          `${kb(bytes).padStart(9)}`,
          billed !== undefined ? `billed ${kb(billed).padStart(9)}` : "",
          cost !== undefined ? `${tusd8(cost)}` : "",
          after ? `(left ${tusd8(BigInt(after.budgetLeft))})` : "",
        ]
          .filter(Boolean)
          .join("  "),
      );
      if (qwenUrl && !stopping) {
        try {
          say(`      ↳ ${await summarize(title, text)}`);
        } catch (err) {
          say(`      ↳ summary failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await new Promise((r) => setTimeout(r, Math.max(0, PACE_MS - 350)));
    }
    if (!stopping) say(`round ${round} done; going round again until the budget is used`);
  }
}

main().catch((err) => {
  say(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
