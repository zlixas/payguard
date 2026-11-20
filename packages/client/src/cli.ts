#!/usr/bin/env node
// payguard: the PayGuard reference client (macOS).
//
//   payguard connect --node https://188-240-81-16.sslip.io --budget 0.2
//   payguard status <channelId>
//   payguard refund <channelId>          after expiry, if the node never closed
//   payguard down                        remove a tunnel left behind by a crash
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type LocalAccount, type Hash, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  BYTES_PER_MB,
  aevumTestnet,
  aevumTestnetDeployment,
  bytesPaidFor,
  decryptKeystore,
  signReceipt,
  signSession,
  wgKeyToBytes32,
} from "@payguard/protocol";
import { checkInfo, checkSession, exitCheck, getInfo, openSession, sayGoodbye, sendReceipt } from "./node-api.ts";
import { findPinnedNode } from "./nodes.ts";
import { UserVault } from "./onchain.ts";
import { confirm, mb, promptHidden, redraw, statusLine, tusd8 } from "./terminal.ts";
import { type PayState, billableUpperBound, initialPayState, isOverbilled, nextReceipt, sinceBaseline } from "./usage.ts";
import { connectedVpns, generateWgKeyPair, readCounters, renderConfig, wgQuick, which } from "./wireguard.ts";

const STATE_DIR = join(homedir(), ".payguard");
const WG_CONF = join(STATE_DIR, "wg", "payguard.conf");
const EXPLORER = aevumTestnet.blockExplorers.default.url;
const deployment = aevumTestnetDeployment;
const ctx = { chainId: deployment.chainId, vault: deployment.vault };

class UserError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (s = "") => console.log(s);

async function unlock(name: string): Promise<LocalAccount> {
  const path = join(homedir(), ".foundry", "keystores", name);
  let json: string;
  try {
    json = readFileSync(path, "utf8");
  } catch {
    throw new UserError(`no keystore at ${path} (make one with: cast wallet new ~/.foundry/keystores ${name})`);
  }
  const account = privateKeyToAccount(decryptKeystore(json, await promptHidden(`Password for keystore "${name}": `)));
  say(`wallet ${account.address}`);
  return account;
}

function saveRecord(channelId: bigint, record: Record<string, unknown>): void {
  const dir = join(STATE_DIR, "channels");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${channelId}.json`), `${JSON.stringify(record, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------- connect

async function connect(opts: { node: string; budget: string; hours: string; account: string; maxPrice: string; dns: string; rpc?: string }) {
  const pin = findPinnedNode(opts.node);
  if (!pin) throw new UserError(`${opts.node} is not a pinned node (see README: Public node)`);
  if (!which("wg-quick")) throw new UserError("wg-quick not found. Install it with: brew install wireguard-tools");
  const budget = parseUnits(opts.budget, 6);
  const maxPrice = parseUnits(opts.maxPrice, 6);
  const hours = Number(opts.hours);
  if (budget <= 0n) throw new UserError("--budget must be positive");
  if (!(hours > 0 && hours <= 72)) throw new UserError("--hours must be between 0 and 72");
  const vpns = await connectedVpns();
  if (vpns.length) say(`warning: other VPNs are connected (${vpns.join(", ")}). They can take over routes or DNS; disconnect them if the exit check fails.`);

  // 1. The node, checked against the pin before anything is signed.
  const info = await getInfo(pin.url);
  const problems = checkInfo(info, pin, deployment, maxPrice);
  if (problems.length) throw new UserError(`refusing this node:\n  - ${problems.join("\n  - ")}`);
  if (hours * 3600 < info.minRemainingSec + 600) throw new UserError(`--hours must leave at least ${Math.ceil((info.minRemainingSec + 600) / 60)} minutes`);
  say(`node      ${pin.url}  (provider ${info.provider}, pinned)`);
  say(`price     ${tusd8(info.pricePerMB)} per MB (1 MB = ${info.billing.bytesPerMB} bytes, ${info.billing.directions})`);
  say(`billing   ${info.billing.counted}`);

  // 2. The wallet and the plan.
  const account = await unlock(opts.account);
  const vault = new UserVault(deployment, aevumTestnet, account, opts.rpc);
  const [{ token, native }, gas, now] = await Promise.all([vault.balances(), vault.openGasCost(), vault.blockTime()]);
  if (token < budget) throw new UserError(`wallet holds ${tusd8(token)}, budget is ${tusd8(budget)}`);
  if (native < gas) throw new UserError(`wallet holds ${native} wei of tQDAY, open() needs about ${gas}`);
  const expiry = now + Math.round(hours * 3600);
  say();
  say(`Open a channel on QDay Aevum Testnet:`);
  say(`  deposit   ${tusd8(budget)}  (≈ ${mb(bytesPaidFor(budget, info.pricePerMB))} at this price)`);
  say(`  provider  ${info.provider}`);
  say(`  expiry    ${new Date(expiry * 1000).toLocaleString()}  (unused deposit comes back when the channel closes)`);
  say(`  gas       ≤ ${(Number(gas) / 1e18).toFixed(6)} tQDAY, one transaction (permit, no separate approve)`);
  say(`  wallet    ${tusd8(token)} now`);
  if (!(await confirm("Send the open() transaction?"))) return say("Nothing sent.");

  // 3. A fresh session key, in memory only: it signs receipts, and can never move funds.
  const session = privateKeyToAccount(generatePrivateKey());
  const opened = await vault.open({ provider: info.provider, signer: session.address, amount: budget, expiry });
  const record = { node: pin.url, channelId: opened.channelId, deposit: budget, expiry, openTx: opened.txHash, signed: 0n };
  saveRecord(opened.channelId, record);
  say(`channel #${opened.channelId} open: ${EXPLORER}/tx/${opened.txHash}`);

  let tunnelUp = false;
  try {
    // 4. Handshake: bind a new WireGuard key to the channel; the answer must carry the pinned server key.
    const wg = generateWgKeyPair();
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = await signSession(session, ctx, { channelId: opened.channelId, wgPublicKey: wgKeyToBytes32(wg.publicKey), issuedAt: BigInt(issuedAt) });
    const s = await openSession(pin.url, { channelId: opened.channelId, wgPublicKey: wg.publicKey, issuedAt, signature });
    const sessionProblems = checkSession(s, pin, info.pricePerMB);
    if (sessionProblems.length) throw new UserError(`handshake refused:\n  - ${sessionProblems.join("\n  - ")}`);

    // 5. Tunnel up. Everything, IPv6 included, goes through it.
    mkdirSync(join(STATE_DIR, "wg"), { recursive: true, mode: 0o700 });
    writeFileSync(WG_CONF, renderConfig({ channelId: opened.channelId, privateKey: wg.privateKey, address: s.clientAddress, serverPublicKey: pin.wgPublicKey, endpoint: pin.endpoint, dns: opts.dns.split(",").map((x) => x.trim()) }), { mode: 0o600 });
    say("bringing the tunnel up (sudo wg-quick; macOS may ask for your login password)");
    const utun = await wgQuick("up", WG_CONF);
    tunnelUp = true;
    say(`tunnel ${utun} up, address ${s.clientAddress}. Ctrl+C to disconnect.`);

    const dns = opts.dns.split(",").map((x) => x.trim());
    const result = await payLoop({ utun, session, channelId: opened.channelId, receiptUrl: s.receiptUrl, pricePerMB: s.pricePerMB, creditBytes: s.creditBytes, budget, endpointIp: pin.endpoint.split(":")[0]!, dns: dns[0]! });
    record.signed = result.signed;
    saveRecord(opened.channelId, record);
    say();
    say(`stopping: ${result.reason}`);

    let closing = false;
    try {
      closing = (await sayGoodbye(s.receiptUrl)).closing;
    } catch {
      // The node may already have cut the tunnel; it still closes before expiry with our latest receipt.
    }
    await wgQuick("down", WG_CONF);
    tunnelUp = false;
    rmSync(WG_CONF, { force: true });
    say("tunnel down");

    if (!closing) return refundHint(opened.channelId, expiry, result.signed === 0n);
    say("waiting for the node to close the channel on chain…");
    const settled = await vault.waitSettled(opened.channelId, 5 * 60_000);
    if (settled?.kind === "closed") {
      say(`channel #${opened.channelId} closed: ${EXPLORER}/tx/${settled.txHash}`);
      say(`  paid to node  ${tusd8(settled.paidToProvider)}`);
      say(`  refunded      ${tusd8(settled.refundedToUser)}`);
      say(`  wallet        ${tusd8((await vault.balances()).token)}`);
    } else {
      say("the node has not closed yet; it must close before expiry with your latest receipt.");
      refundHint(opened.channelId, expiry, false);
    }
  } catch (err) {
    if (tunnelUp) await wgQuick("down", WG_CONF).catch(() => say(`could not remove the tunnel; run: payguard down`));
    rmSync(WG_CONF, { force: true });
    say(`\nchannel #${opened.channelId} stays open on chain.`);
    refundHint(opened.channelId, expiry, record.signed === 0n);
    throw err;
  }
}

function refundHint(channelId: bigint, expiry: number, nothingSigned: boolean): void {
  const when = new Date(expiry * 1000).toLocaleString();
  say(nothingSigned
    ? `No receipt was signed, so the node cannot take anything. After ${when} get the whole deposit back with: payguard refund ${channelId}`
    : `If the node never closes, after ${when} get the deposit back with: payguard refund ${channelId}`);
}

type LoopInput = {
  utun: string;
  session: LocalAccount;
  channelId: bigint;
  receiptUrl: string;
  pricePerMB: bigint;
  creditBytes: bigint;
  budget: bigint;
  endpointIp: string;
  dns: string;
};

/** Pays as the counters grow until the budget is used, the user presses Ctrl+C, or something is wrong. */
async function payLoop(p: LoopInput): Promise<{ reason: string; signed: bigint }> {
  const policy = { pricePerMB: p.pricePerMB, deposit: p.budget, aheadBytes: BYTES_PER_MB / 2n, everyBytes: BYTES_PER_MB / 4n, creditBytes: p.creditBytes };
  let state: PayState = initialPayState;
  let failures = 0;
  let note = "";
  let reason: string | undefined;
  let exitChecked = false;

  const onSigint = () => {
    if (reason) {
      say("\nforcing: removing the tunnel");
      void wgQuick("down", WG_CONF).finally(() => process.exit(130));
    }
    reason = "Ctrl+C";
  };
  process.on("SIGINT", onSigint);
  // The tunnel is brand new: whatever its counters show now is not ours (macOS reuses utun interfaces).
  const baseline = await readCounters(p.utun);
  const t0 = Date.now();
  const elapsed = () => (Date.now() - t0) / 1000;
  const used = async () => billableUpperBound(sinceBaseline(await readCounters(p.utun), baseline), elapsed());
  try {
    while (!reason) {
      const usedBytes = await used();
      const step = nextReceipt(usedBytes, state, policy);
      if (step.kind === "budget_end") {
        reason = "budget used";
        break;
      }
      if (step.kind === "pay") {
        try {
          const signature = await signReceipt(p.session, ctx, { channelId: p.channelId, cumulativeAmount: step.amount });
          const r = await sendReceipt(p.receiptUrl, p.channelId, step.amount, signature);
          const now = await used();
          state = { signedAmount: r.acceptedAmount, signedAtBytes: usedBytes, nodeBilledBytes: r.billedBytes, usedAtNodeReport: now };
          failures = 0;
          note = "";
          if (isOverbilled(r.billedBytes, now)) reason = `the node billed ${mb(r.billedBytes)}, more than the ${mb(now)} we can have used`;
        } catch (err) {
          failures++;
          note = `receipt failed ×${failures}: ${err instanceof Error ? err.message : String(err)}`;
          if (failures >= 5) reason = "the node stopped answering";
        }
      }
      if (!exitChecked && state.signedAmount > 0n) {
        exitChecked = true;
        const x = await exitCheck(p.dns);
        say(`\nexit IPv4 ${x.ipv4 ?? "unreachable"}${x.ipv4 === p.endpointIp ? " (the node)" : ""}  │  DNS via ${p.dns} ${x.dns ? "ok" : "FAILED"}  │  IPv6 ${x.ipv6 ? `REACHABLE as ${x.ipv6}` : "blocked"}`);
        if (x.ipv6) reason = "IPv6 leaks around the tunnel";
        else if (x.ipv4 !== p.endpointIp) reason = x.ipv4 ? `traffic leaves from ${x.ipv4}, not the node` : "nothing gets out through the tunnel; run scripts/diag-exit.sh (docs/DEPLOY.md: Troubleshooting)";
        else if (!x.dns) reason = `DNS through the tunnel (${p.dns}) does not answer`;
      }
      redraw(statusLine({ usedBytes, nodeBilledBytes: state.nodeBilledBytes, paid: state.signedAmount, budget: p.budget, elapsedSec: Math.floor(elapsed()), note }));
      if (!reason) await sleep(500);
    }
  } finally {
    process.off("SIGINT", onSigint);
  }
  return { reason: reason!, signed: state.signedAmount };
}

// ---------------------------------------------------------------- status, refund, down

async function status(id: bigint) {
  const vault = new UserVault(deployment, aevumTestnet, privateKeyToAccount(generatePrivateKey()));
  const ch = await vault.readChannel(id);
  if (!ch) return say(`channel #${id} is settled (closed or refunded), or never existed`);
  const left = ch.expiry - (await vault.blockTime());
  say(`channel #${id}: deposit ${tusd8(ch.deposit)}, user ${ch.user}, provider ${ch.provider}`);
  say(left > 0 ? `expires in ${Math.ceil(left / 60)} min (${new Date(ch.expiry * 1000).toLocaleString()})` : "expired: the user can refund");
}

async function refund(id: bigint, accountName: string) {
  const account = await unlock(accountName);
  const vault = new UserVault(deployment, aevumTestnet, account);
  const ch = await vault.readChannel(id);
  if (!ch) throw new UserError(`channel #${id} is already settled`);
  if (ch.user.toLowerCase() !== account.address.toLowerCase()) throw new UserError(`channel #${id} belongs to ${ch.user}`);
  const left = ch.expiry - (await vault.blockTime());
  if (left > 0) throw new UserError(`channel #${id} expires in ${Math.ceil(left / 60)} min; refund() only works after expiry`);
  if (!(await confirm(`Refund ${tusd8(ch.deposit)} from channel #${id}?`))) return say("Nothing sent.");
  const tx: Hash = await vault.refund(id);
  say(`refunded: ${EXPLORER}/tx/${tx}`);
}

// ---------------------------------------------------------------- main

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
    },
  });
  const [command, arg] = positionals;
  if (command === "connect" && values.node) {
    await connect({ node: values.node, budget: values.budget, hours: values.hours, account: values.account, maxPrice: values["max-price"], dns: values.dns, rpc: values.rpc });
  } else if (command === "status" && arg && /^\d+$/.test(arg)) {
    await status(BigInt(arg));
  } else if (command === "refund" && arg && /^\d+$/.test(arg)) {
    await refund(BigInt(arg), values.account);
  } else if (command === "down") {
    await wgQuick("down", WG_CONF);
    rmSync(WG_CONF, { force: true });
    say("tunnel down");
  } else {
    say("usage: payguard connect --node <url> [--budget 0.2] [--hours 1] [--account user] [--max-price 0.001]");
    say("       payguard status <channelId> | payguard refund <channelId> | payguard down");
    process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(`\nerror: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
