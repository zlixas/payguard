// Builds the static replay of testnet run 2 into replay/dist: the live panel's own page, app.js and
// receipt.js, plus a banner, replay controls and replay.js. No server code is copied, and the live
// panel's files are only read, so its loopback Host check stays exactly as it is.
//
//   pnpm --filter @payguard/demo build:replay
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const panel = new URL("../", import.meta.url);
const here = new URL("./", import.meta.url);
const dist = new URL("./dist/", import.meta.url);

const REPO = "https://github.com/zlixas/payguard";
const VIDEO = "https://youtu.be/nH89oN_nffc";
const EXPLORER = "https://explorer-test.qday.info";
const VAULT = "0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6";
const NODE = "0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84";

const css = `
  .replay-banner { background: var(--accent-bg); border: 1px solid var(--accent); border-radius: 12px; padding: 12px 14px; margin-top: 14px; font-size: 14px; }
  .replay-banner p { margin: 0; }
  .replay-banner .links-row { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 4px 14px; }
  .replay-banner code { font-family: var(--mono); font-size: 13px; overflow-wrap: anywhere; }
  .replay-bar { position: sticky; top: 0; z-index: 5; background: var(--bg); padding: 10px 0; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; border-bottom: 1px solid var(--line); }
  .replay-bar button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
  .replay-bar .clock { font-family: var(--mono); font-size: 14px; font-variant-numeric: tabular-nums; margin-left: auto; }
  .replay-bar input[type=range] { flex: 1 1 100%; accent-color: var(--accent); }
  .replay-notice { font-size: 13px; background: var(--warn-bg); color: var(--warn); border-radius: 8px; padding: 6px 10px; flex: 1 1 100%; }
  .replay-small { font-size: 12px; color: var(--muted); margin-top: 6px; }
`;

const banner = `
  <section class="replay-banner" aria-label="About this replay">
    <p><b>Replay of a real QDay Aevum testnet run (9 Dec 2026)</b> · every transaction links to the explorer · run it live yourself: <code>./demo/up.sh offline</code></p>
    <div class="links-row">
      <a href="${REPO}" target="_blank" rel="noopener">GitHub repo ↗</a>
      <a href="${VIDEO}" target="_blank" rel="noopener">Demo video ↗</a>
      <a href="${REPO}/blob/main/docs/TESTNET-RUN-2.md" target="_blank" rel="noopener">Run notes ↗</a>
      <a href="${EXPLORER}/address/${VAULT}?tab=contract" target="_blank" rel="noopener">ChannelVault <code>${VAULT.slice(0, 6)}…${VAULT.slice(-4)}</code> ↗</a>
      <a href="${EXPLORER}/address/${NODE}" target="_blank" rel="noopener">Node <code>${NODE.slice(0, 6)}…${NODE.slice(-4)}</code> ↗</a>
    </div>
    <p class="replay-small">Recorded from the agents' logs and the chain: every channel's deposit, payout, refund, gas and time is from its
      ChannelOpened / ChannelClosed event. Between two pages, an honest agent's MB and receipt count are spread in proportion; its paid amount is exact.</p>
  </section>
  <div class="replay-bar" role="toolbar" aria-label="Replay controls">
    <button id="rp-play" aria-pressed="true">❚❚ Pause</button>
    <button data-speed="1" aria-pressed="false">1×</button>
    <button data-speed="4" aria-pressed="true">4×</button>
    <button data-speed="10" aria-pressed="false">10×</button>
    <button id="rp-restart">↺ Restart</button>
    <span class="clock" id="rp-clock" aria-live="off">–</span>
    <input id="rp-seek" type="range" min="0" max="134" step="0.1" value="0" aria-label="Replay position">
    <div class="replay-notice" id="rp-skip" hidden>⏩ Skipped ~54 idle minutes: at 16:13:04 the node closed Trudy's channel by itself with her last valid receipt.</div>
    <div class="replay-notice" id="rp-notice" hidden></div>
  </div>
`;

function replaceOnce(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error(`build: expected exactly one ${JSON.stringify(from)} in index.html`);
  return text.replace(from, to);
}

let html = readFileSync(new URL("index.html", panel), "utf8");
html = replaceOnce(html, "<title>PayGuard demo</title>", `<title>PayGuard replay</title>\n<meta name="description" content="Replay of a real PayGuard run on QDay Aevum Testnet: AI agents pay a VPN node per megabyte over payment channels.">`);
html = replaceOnce(html, "</style>", `${css}</style>`);
html = replaceOnce(html, '<section class="hero"', `${banner}\n  <section class="hero"`);
html = replaceOnce(html, '<script src="/app.js"></script>', '<script src="/replay.js"></script>\n<script src="/app.js"></script>');

rmSync(dist, { recursive: true, force: true });
mkdirSync(new URL("vendor/", dist), { recursive: true });
writeFileSync(new URL("index.html", dist), html);
for (const f of ["app.js", "receipt.js", "vendor/qrcode.js"]) copyFileSync(new URL(f, panel), new URL(f, dist));
for (const f of ["replay.js", "run-2.json"]) copyFileSync(new URL(f, here), new URL(f, dist));
console.log("replay built:", dist.pathname);
