#!/usr/bin/env node
// payguard: the PayGuard reference client (macOS).
//
//   payguard setup                       install the pinned wireproxy (once)
//   payguard connect --node https://your-node.example --pin-file node-pin.json --budget 0.2
//                                        app-level proxy on 127.0.0.1:1080 (SOCKS5) and :1081 (HTTP)
//   payguard connect ... --full-tunnel   the whole machine through wg-quick (needs sudo)
//   payguard run --node <url> --pin-file <file> --budget 0.01 -- <command> [args...]
//                                        one budgeted process through the proxy; SIGTERM when the budget is used
//   payguard status <channelId>
//   payguard refund <channelId>          after expiry, if the node never closed
//   payguard down                        remove a full tunnel left behind by a crash
import { type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Hash, type LocalAccount, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type InfoResponse, type SessionResponse, bytesPaidFor, decryptKeystore, readPasswordFile, signSession, wgKeyToBytes32 } from "@payguard/protocol";
import { checkInfo, checkSession, getInfo, openSession, sayGoodbye } from "./node-api.ts";
import { type Network, aevumNetwork, loadNetwork, loadPin, txLink } from "./network.ts";
import { type PinnedNode } from "./nodes.ts";
import { UserVault } from "./onchain.ts";
import { type PayLoopResult, payLoop } from "./payloop.ts";
import { Reporter } from "./report.ts";
import { StatusServer, describeExit, startChild, stopChild } from "./run.ts";
import { confirm, mb, promptHidden, tusd8 } from "./terminal.ts";
import { type Tunnel } from "./tunnel.ts";
import { FullTunnel } from "./tunnel-full.ts";
import { ProxyTunnel, assertWireproxy, installWireproxy, newCredentials, WIREPROXY, WIREPROXY_BIN } from "./tunnel-proxy.ts";
import { DEFAULT_PEER_RATE, policyFor } from "./usage.ts";
import { connectedVpns, generateWgKeyPair, wgQuick, which } from "./wireguard.ts";

const STATE_DIR = join(homedir(), ".payguard");
const WG_CONF = join(STATE_DIR, "wg", "payguard.conf");
const PROXY_CONF = join(STATE_DIR, "run", "wireproxy.conf");
let activeReporter: Reporter | undefined;

// Aevum Testnet unless --deployment-file says otherwise (the Docker demo's anvil chain).
let net: Network = aevumNetwork;
let deployment = net.deployment;
let ctx = { chainId: deployment.chainId, vault: deployment.vault };

function useNetwork(n: Network): void {
  net = n;
  deployment = n.deployment;
  ctx = { chainId: deployment.chainId, vault: deployment.vault };
}

class UserError extends Error {}

const say = (s = "") => console.log(s);

/**
 * The wallet: ~/.foundry/keystores/<name>, or a keystore file given with --keystore. The password is
 * typed, or read from --password-file (a Docker secret in the demo; never an argument or env var).
 */
async function unlock(name: string, keystore?: string, passwordFile?: string): Promise<LocalAccount> {
  const path = keystore ?? join(homedir(), ".foundry", "keystores", name);
  let json: string;
  try {
    json = readFileSync(path, "utf8");
  } catch {
    throw new UserError(`no keystore at ${path} (make one with: cast wallet new ~/.foundry/keystores ${name})`);
  }
  const password = passwordFile ? readPasswordFile(passwordFile) : await promptHidden(`Password for keystore "${name}": `);
  const account = privateKeyToAccount(decryptKeystore(json, password));
  say(`wallet ${account.address}`);
  return account;
}

function saveRecord(channelId: bigint, record: Record<string, unknown>): void {
  const dir = join(STATE_DIR, "channels");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${channelId}.json`), `${JSON.stringify(record, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------- shared: open a channel and bring a tunnel up

export type ConnectOptions = {
  node: string;
  budget: string;
  hours: string;
  account: string;
  maxPrice: string;
  dns: string;
  rpc?: string;
  fullTunnel: boolean;
  socksPort: number;
  httpPort: number;
  keystore?: string;
  passwordFile?: string;
  /** Skip the confirmation before open(). Only accepted together with --password-file. */
  yes: boolean;
  pinFile?: string;
  reporter: Reporter;
};

type Connection = {
  pin: PinnedNode;
  info: InfoResponse;
  vault: UserVault;
  session: LocalAccount;
  channelId: bigint;
  expiry: number;
  budget: bigint;
  s: SessionResponse;
  tunnel: Tunnel;
  record: { node: string; channelId: bigint; deposit: bigint; expiry: number; openTx: Hash; signed: bigint };
};

/**
 * Checks the node against its pin, asks before the one transaction, opens the channel, does the
 * handshake and brings the tunnel up. If anything fails after open(), the tunnel is removed and the
 * user is told how to get the deposit back.
 */
async function establish(opts: ConnectOptions): Promise<Connection | undefined> {
  const pin = loadPin(opts.node, opts.pinFile);
  if (!pin) {
    throw new UserError(
      `${opts.node} is not pinned. Get the node's pin (url, provider, wgPublicKey, endpoint) from its operator ` +
        "and pass it with --pin-file <file> or PAYGUARD_PIN_FILE.",
    );
  }
  if (opts.fullTunnel && !which("wg-quick")) throw new UserError("wg-quick not found. Install it with: brew install wireguard-tools");
  if (!opts.fullTunnel) await assertWireproxy().catch((e: Error) => Promise.reject(new UserError(e.message)));
  const budget = parseUnits(opts.budget, 6);
  const maxPrice = parseUnits(opts.maxPrice, 6);
  const hours = Number(opts.hours);
  if (budget <= 0n) throw new UserError("--budget must be positive");
  if (!(hours > 0 && hours <= 72)) throw new UserError("--hours must be between 0 and 72");
  if (opts.fullTunnel) {
    const vpns = await connectedVpns();
    if (vpns.length) say(`warning: other VPNs are connected (${vpns.join(", ")}). They can take over routes or DNS; disconnect them if the exit check fails.`);
  }

  // 1. The node, checked against the pin before anything is signed.
  const info = await getInfo(pin.url);
  const problems = checkInfo(info, pin, deployment, maxPrice);
  if (problems.length) throw new UserError(`refusing this node:\n  - ${problems.join("\n  - ")}`);
  if (hours * 3600 < info.minRemainingSec + 600) throw new UserError(`--hours must leave at least ${Math.ceil((info.minRemainingSec + 600) / 60)} minutes`);
  say(`node      ${pin.url}  (provider ${info.provider}, pinned)`);
  say(`price     ${tusd8(info.pricePerMB)} per MB (1 MB = ${info.billing.bytesPerMB} bytes, ${info.billing.directions})`);
  say(`billing   ${info.billing.counted}`);
  say(`mode      ${opts.fullTunnel ? "full tunnel: every app on this Mac goes through the node" : `app-level proxy on 127.0.0.1: only apps you point at it go through the node and are billed`}`);

  // 2. The wallet and the plan.
  const account = await unlock(opts.account, opts.keystore, opts.passwordFile);
  const vault = new UserVault(deployment, net.chain, account, opts.rpc);
  const [{ token, native }, gas, now] = await Promise.all([vault.balances(), vault.openGasCost(), vault.blockTime()]);
  if (token < budget) throw new UserError(`wallet holds ${tusd8(token)}, budget is ${tusd8(budget)}`);
  if (native < gas) throw new UserError(`wallet holds ${native} wei of tQDAY, open() needs about ${gas}`);
  const expiry = now + Math.round(hours * 3600);
  say();
  say(`Open a channel on ${net.chain.name === "QDay Aevum Testnet" ? "QDay Aevum Testnet" : `chain ${deployment.chainId}`}:`);
  say(`  deposit   ${tusd8(budget)}  (≈ ${mb(bytesPaidFor(budget, info.pricePerMB))} at this price)`);
  say(`  provider  ${info.provider}`);
  say(`  expiry    ${new Date(expiry * 1000).toLocaleString()}  (unused deposit comes back when the channel closes)`);
  say(`  gas       ≤ ${(Number(gas) / 1e18).toFixed(6)} tQDAY, one transaction (permit, no separate approve)`);
  say(`  wallet    ${tusd8(token)} now`);
  if (opts.yes) say("--yes: sending without asking");
  else if (!(await confirm("Send the open() transaction?"))) {
    say("Nothing sent.");
    return undefined;
  }
  opts.reporter.send({ type: "opening", user: account.address, budget, pricePerMB: info.pricePerMB });

  // 3. A fresh session key, in memory only: it signs receipts, and can never move funds.
  const session = privateKeyToAccount(generatePrivateKey());
  const opened = await vault.open({ provider: info.provider, signer: session.address, amount: budget, expiry });
  const record = { node: pin.url, channelId: opened.channelId, deposit: budget, expiry, openTx: opened.txHash, signed: 0n };
  saveRecord(opened.channelId, record);
  say(`channel #${opened.channelId} open: ${txLink(net, opened.txHash)}`);
  opts.reporter.send({ type: "opened", channelId: opened.channelId, openTx: opened.txHash, user: account.address, budget });

  try {
    // 4. Handshake: bind a new WireGuard key to the channel; the answer must carry the pinned server key.
    const wg = generateWgKeyPair();
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = await signSession(session, ctx, { channelId: opened.channelId, wgPublicKey: wgKeyToBytes32(wg.publicKey), issuedAt: BigInt(issuedAt) });
    const s = await openSession(pin.url, { channelId: opened.channelId, wgPublicKey: wg.publicKey, issuedAt, signature });
    const sessionProblems = checkSession(s, pin, info.pricePerMB);
    if (sessionProblems.length) throw new UserError(`handshake refused:\n  - ${sessionProblems.join("\n  - ")}`);

    // 5. The tunnel.
    const dns = opts.dns.split(",").map((x) => x.trim());
    let tunnel: Tunnel;
    if (opts.fullTunnel) {
      mkdirSync(join(STATE_DIR, "wg"), { recursive: true, mode: 0o700 });
      say("bringing the tunnel up (sudo wg-quick; macOS may ask for your login password)");
      const t = await FullTunnel.start({ channelId: opened.channelId, privateKey: wg.privateKey, address: s.clientAddress, serverPublicKey: pin.wgPublicKey, endpoint: pin.endpoint, dns }, WG_CONF);
      say(`tunnel ${t.utun} up, address ${s.clientAddress}. Ctrl+C to disconnect.`);
      tunnel = t;
    } else {
      mkdirSync(join(STATE_DIR, "run"), { recursive: true, mode: 0o700 });
      const t = await ProxyTunnel.start(
        { privateKey: wg.privateKey, address: s.clientAddress, serverPublicKey: pin.wgPublicKey, endpoint: pin.endpoint, dns: dns[0]!, socksPort: opts.socksPort, httpPort: opts.httpPort, ...newCredentials() },
        PROXY_CONF,
      );
      tunnel = t;
    }
    opts.reporter.send({ type: "tunnel", channelId: opened.channelId, clientAddress: s.clientAddress });
    return { pin, info, vault, session, channelId: opened.channelId, expiry, budget, s, tunnel, record };
  } catch (err) {
    opts.reporter.send({ type: "error", message: err instanceof Error ? err.message : String(err) });
    say(`\nchannel #${opened.channelId} stays open on chain.`);
    refundHint(opened.channelId, expiry, true);
    throw err;
  }
}

function policyOf(c: Connection) {
  const rate = c.info.billing.peerRateBytesPerSec ?? DEFAULT_PEER_RATE;
  return policyFor(rate, c.s.pricePerMB, c.budget, c.s.creditBytes);
}

/** Says goodbye (the node closes now), removes the tunnel and reports how the channel settled. */
async function finish(c: Connection, result: PayLoopResult, reporter: Reporter): Promise<void> {
  c.record.signed = result.signed;
  saveRecord(c.channelId, c.record);
  let closing = false;
  try {
    closing = (await sayGoodbye(c.s.receiptUrl, c.tunnel.dispatcher)).closing;
  } catch {
    // The node may already have cut the tunnel; it still closes before expiry with our latest receipt.
  }
  await c.tunnel.down();
  say("tunnel down");

  reporter.send({ type: "stopped", reason: result.reason, budgetUsed: result.budgetUsed, signed: result.signed, receipts: result.receipts, usedBytes: result.usedBytes, nodeBilledBytes: result.nodeBilledBytes, closing });
  if (!closing && result.signed === 0n) return refundHint(c.channelId, c.expiry, true);
  // Without an answer to goodbye the node may still be closing (for example because the deposit was
  // used up): watch the chain for a while before giving the refund hint.
  say("waiting for the node to close the channel on chain…");
  const settled = await c.vault.waitSettled(c.channelId, closing ? 5 * 60_000 : 30_000);
  if (settled?.kind === "closed") {
    say(`channel #${c.channelId} closed: ${txLink(net, settled.txHash)}`);
    reporter.send({ type: "settled", channelId: c.channelId, closeTx: settled.txHash, paidToProvider: settled.paidToProvider, refundedToUser: settled.refundedToUser });
    say(`  paid to node  ${tusd8(settled.paidToProvider)}`);
    say(`  refunded      ${tusd8(settled.refundedToUser)}`);
    say(`  wallet        ${tusd8((await c.vault.balances()).token)}`);
  } else {
    say("the node has not closed yet; it must close before expiry with your latest receipt.");
    refundHint(c.channelId, c.expiry, false);
  }
}

function refundHint(channelId: bigint, expiry: number, nothingSigned: boolean): void {
  const when = new Date(expiry * 1000).toLocaleString();
  say(nothingSigned
    ? `No receipt was signed, so the node cannot take anything. After ${when} get the whole deposit back with: payguard refund ${channelId}`
    : `If the node never closes, after ${when} get the deposit back with: payguard refund ${channelId}`);
}

// ---------------------------------------------------------------- connect

async function connect(opts: ConnectOptions) {
  const c = await establish(opts);
  if (!c) return;
  let result: PayLoopResult;
  try {
    if (c.tunnel instanceof ProxyTunnel) {
      say("proxy ready. Only apps pointed at it go through the node, and only their traffic is billed:");
      say(`  HTTP     ${c.tunnel.httpUrl}    (HTTPS sites; CONNECT only)`);
      say(`  SOCKS5   ${c.tunnel.socksUrl}`);
      say(`  try      curl -x ${c.tunnel.httpUrl} https://1.1.1.1/cdn-cgi/trace`);
      say(`  or       export HTTPS_PROXY=${c.tunnel.httpUrl} ALL_PROXY=${c.tunnel.socksUrl}`);
      say("Ctrl+C to disconnect.");
    }
    result = await payLoop({ tunnel: c.tunnel, session: c.session, ctx, channelId: c.channelId, receiptUrl: c.s.receiptUrl, policy: policyOf(c) });
  } catch (err) {
    await c.tunnel.down().catch(() => say("could not remove the tunnel; for --full-tunnel run: payguard down"));
    say(`\nchannel #${c.channelId} stays open on chain until the node closes it.`);
    refundHint(c.channelId, c.expiry, c.record.signed === 0n);
    throw err;
  }
  say();
  say(`stopping: ${result.reason}`);
  await finish(c, result, opts.reporter);
}

// ---------------------------------------------------------------- run

/**
 * Opens a channel, brings the proxy up and runs one command with the proxy settings in its own
 * environment. When the budget is used, the command gets SIGTERM and the channel closes.
 */
async function run(opts: ConnectOptions, argv: string[]) {
  if (opts.fullTunnel) throw new UserError("payguard run uses the app-level proxy; drop --full-tunnel");
  if (argv.length === 0) throw new UserError("usage: payguard run --node <url> --pin-file <file> --budget 0.01 -- <command> [args...]");
  const c = await establish(opts);
  if (!c) return;
  const tunnel = c.tunnel as ProxyTunnel;
  const status = await StatusServer.start();
  let child: ChildProcess | undefined;
  let childEnded: string | undefined;
  let result: PayLoopResult;
  try {
    say(`[payguard] channel #${c.channelId}, budget ${tusd8(c.budget)}. The agent starts once the exit check passes.`);
    result = await payLoop(
      { tunnel, session: c.session, ctx, channelId: c.channelId, receiptUrl: c.s.receiptUrl, policy: policyOf(c) },
      {
        render: false,
        onStatus: (s) => {
          status.update(s);
          opts.reporter.status({ channelId: c.channelId, ...s });
        },
        onReady: () => {
          say(`[payguard] starting: ${argv.join(" ")}`);
          opts.reporter.send({ type: "ready", channelId: c.channelId });
          const started = startChild(argv, { ...tunnel.proxyEnv(), PAYGUARD_STATUS_URL: status.url, NODE_USE_ENV_PROXY: "1" });
          started.once("exit", () => (childEnded = describeExit(started)));
          started.once("error", (err) => (childEnded = `could not start: ${err.message}`));
          child = started;
        },
        stopReason: () => (childEnded ? `the agent finished (${childEnded})` : undefined),
      },
    );
  } catch (err) {
    if (child) await stopChild(child);
    await status.close();
    await tunnel.down().catch(() => undefined);
    say(`\nchannel #${c.channelId} stays open on chain until the node closes it.`);
    refundHint(c.channelId, c.expiry, c.record.signed === 0n);
    throw err;
  }

  if (child && !childEnded) {
    const bar = `[payguard] ${"━".repeat(66)}`;
    say(bar);
    say(result.budgetUsed
      ? `[payguard] BUDGET USED: ${tusd8(result.signed)} of ${tusd8(c.budget)} paid. Sending SIGTERM to the agent (pid ${child.pid}).`
      : `[payguard] stopping (${result.reason}). Sending SIGTERM to the agent (pid ${child.pid}).`);
    say(bar);
    opts.reporter.send({ type: result.budgetUsed ? "budget_used" : "stopping", reason: result.reason, signed: result.signed, pid: child.pid });
    say(`[payguard] agent ${await stopChild(child)}`);
  }
  await status.close();
  say(`[payguard] stopping: ${result.reason}`);
  await finish(c, result, opts.reporter);
}

// ---------------------------------------------------------------- setup, status, refund, down

async function setup() {
  say(`installing wireproxy ${WIREPROXY.version} (github.com/windtf/wireproxy, ISC) to ${WIREPROXY_BIN}`);
  say("the download is checked against a sha256 pinned in packages/client/src/tunnel-proxy.ts");
  await installWireproxy();
  say("ok");
}

async function status(id: bigint) {
  const vault = new UserVault(deployment, net.chain, privateKeyToAccount(generatePrivateKey()));
  const ch = await vault.readChannel(id);
  if (!ch) return say(`channel #${id} is settled (closed or refunded), or never existed`);
  const left = ch.expiry - (await vault.blockTime());
  say(`channel #${id}: deposit ${tusd8(ch.deposit)}, user ${ch.user}, provider ${ch.provider}`);
  say(left > 0 ? `expires in ${Math.ceil(left / 60)} min (${new Date(ch.expiry * 1000).toLocaleString()})` : "expired: the user can refund");
}

async function refund(id: bigint, accountName: string) {
  const account = await unlock(accountName);
  const vault = new UserVault(deployment, net.chain, account);
  const ch = await vault.readChannel(id);
  if (!ch) throw new UserError(`channel #${id} is already settled`);
  if (ch.user.toLowerCase() !== account.address.toLowerCase()) throw new UserError(`channel #${id} belongs to ${ch.user}`);
  const left = ch.expiry - (await vault.blockTime());
  if (left > 0) throw new UserError(`channel #${id} expires in ${Math.ceil(left / 60)} min; refund() only works after expiry`);
  if (!(await confirm(`Refund ${tusd8(ch.deposit)} from channel #${id}?`))) return say("Nothing sent.");
  const tx: Hash = await vault.refund(id);
  say(`refunded: ${txLink(net, tx)}`);
}

// ---------------------------------------------------------------- main

function port(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) throw new UserError(`${flag} must be a port number`);
  return Number(value);
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      node: { type: "string" },
      budget: { type: "string", default: "0.2" },
      hours: { type: "string", default: "1" },
      account: { type: "string", default: "user" },
      "max-price": { type: "string", default: "0.001" },
      dns: { type: "string", default: "1.1.1.1,1.0.0.1" },
      rpc: { type: "string" },
      "full-tunnel": { type: "boolean", default: false },
      "socks-port": { type: "string", default: "1080" },
      "http-port": { type: "string", default: "1081" },
      keystore: { type: "string" },
      "password-file": { type: "string" },
      yes: { type: "boolean", default: false },
      "pin-file": { type: "string" },
      "deployment-file": { type: "string" },
      "report-url": { type: "string" },
      "report-id": { type: "string", default: "payguard" },
    },
  });
  useNetwork(loadNetwork(values["deployment-file"]));
  if (values.yes && !values["password-file"]) throw new UserError("--yes is only for unattended runs with --password-file");
  const [command, arg] = positionals;
  const connectOptions = (node: string): ConnectOptions => ({
    node,
    budget: values.budget,
    hours: values.hours,
    account: values.account,
    maxPrice: values["max-price"],
    dns: values.dns,
    rpc: values.rpc,
    fullTunnel: values["full-tunnel"],
    socksPort: port(values["socks-port"], "--socks-port"),
    httpPort: port(values["http-port"], "--http-port"),
    keystore: values.keystore,
    passwordFile: values["password-file"],
    yes: values.yes,
    pinFile: values["pin-file"] ?? process.env.PAYGUARD_PIN_FILE,
    reporter: (activeReporter = new Reporter(values["report-url"], values["report-id"])),
  });
  if (command === "run" && values.node) {
    await run(connectOptions(values.node), positionals.slice(1));
  } else if (command === "connect" && values.node) {
    await connect(connectOptions(values.node));
  } else if (command === "setup") {
    await setup();
  } else if (command === "status" && arg && /^\d+$/.test(arg)) {
    await status(BigInt(arg));
  } else if (command === "refund" && arg && /^\d+$/.test(arg)) {
    await refund(BigInt(arg), values.account);
  } else if (command === "down") {
    await wgQuick("down", WG_CONF);
    rmSync(WG_CONF, { force: true });
    say("tunnel down");
  } else {
    say("usage: payguard setup");
    say("       payguard connect --node <url> --pin-file <file> [--budget 0.2] [--hours 1] [--account user] [--max-price 0.001]");
    say("                        [--socks-port 1080] [--http-port 1081] [--full-tunnel]");
    say("       payguard run --node <url> --budget 0.01 [connect options] -- <command> [args...]");
    say("       payguard status <channelId> | payguard refund <channelId> | payguard down");
    process.exitCode = 2;
  }
}

main()
  .then(() => activeReporter?.flush())
  .catch((err) => {
  console.error(`\nerror: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
