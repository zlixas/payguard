// The three attackers. Each uses the real client pieces (permit-only open, pinned handshake,
// wireproxy, the pay loop) for everything except the one rule it tries to break, and reports to the
// panel what the node did about it.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { type Hex, type LocalAccount, concat, hexToBigInt, numberToHex, parseUnits, slice } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type Dispatcher, fetch } from "undici";
import { BYTES_PER_MB, type VaultContext, costOfBytes, decryptKeystore, readPasswordFile, signReceipt, signSession, wgKeyToBytes32 } from "@payguard/protocol";
import { type Network, loadNetwork, loadPin } from "@payguard/client/network.ts";
import { NodeError, checkInfo, checkSession, getInfo, openSession, sayGoodbye, sendReceipt } from "@payguard/client/node-api.ts";
import { UserVault } from "@payguard/client/onchain.ts";
import { payLoop } from "@payguard/client/payloop.ts";
import { type Reporter } from "@payguard/client/report.ts";
import { ProxyTunnel, newCredentials } from "@payguard/client/tunnel-proxy.ts";
import { DEFAULT_PEER_RATE, policyFor } from "@payguard/client/usage.ts";
import { generateWgKeyPair } from "@payguard/client/wireguard.ts";
import { type AgentSpec, DEMO_PRICE_PER_MB, NODE_URL, files, topicUrl } from "./common.ts";

const MB = BYTES_PER_MB;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

type Connected = Awaited<ReturnType<typeof connect>>;

/** Opens a channel and brings up the proxy, exactly as an honest client would. */
async function connect(spec: AgentSpec, keystore: string, passwordFile: string, reporter: Reporter) {
  const net: Network = loadNetwork(files.deployment);
  const ctx: VaultContext = { chainId: net.deployment.chainId, vault: net.deployment.vault };
  const pin = loadPin(NODE_URL, files.node);
  if (!pin) throw new Error("no pin for the demo node");
  const info = await getInfo(NODE_URL);
  const problems = checkInfo(info, pin, net.deployment, DEMO_PRICE_PER_MB);
  if (problems.length) throw new Error(problems.join("; "));

  const account = privateKeyToAccount(decryptKeystore(readFileSync(keystore, "utf8"), readPasswordFile(passwordFile)));
  const vault = new UserVault(net.deployment, net.chain, account);
  const budget = parseUnits(spec.budget, 6);
  const expiry = (await vault.blockTime()) + 3600;
  const session = privateKeyToAccount(generatePrivateKey());
  reporter.send({ type: "opening", user: account.address, budget, pricePerMB: info.pricePerMB });
  const opened = await vault.open({ provider: info.provider, signer: session.address, amount: budget, expiry });
  reporter.send({ type: "opened", channelId: opened.channelId, openTx: opened.txHash, user: account.address, budget });

  const wg = generateWgKeyPair();
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await signSession(session, ctx, { channelId: opened.channelId, wgPublicKey: wgKeyToBytes32(wg.publicKey), issuedAt: BigInt(issuedAt) });
  const s = await openSession(NODE_URL, { channelId: opened.channelId, wgPublicKey: wg.publicKey, issuedAt, signature });
  const sessionProblems = checkSession(s, pin, info.pricePerMB);
  if (sessionProblems.length) throw new Error(sessionProblems.join("; "));
  const tunnel = await ProxyTunnel.start(
    { privateKey: wg.privateKey, address: s.clientAddress, serverPublicKey: pin.wgPublicKey, endpoint: pin.endpoint, dns: "1.1.1.1", socksPort: 1080, httpPort: 1081, ...newCredentials() },
    "/tmp/wireproxy.conf",
  );
  reporter.send({ type: "tunnel", channelId: opened.channelId, clientAddress: s.clientAddress });
  const policy = policyFor(info.billing.peerRateBytesPerSec ?? DEFAULT_PEER_RATE, s.pricePerMB, budget, s.creditBytes);
  return { net, ctx, info, vault, account, session, channelId: opened.channelId, s, tunnel, wg, budget, policy };
}

/**
 * Downloads the agent's topics through the proxy until `until()` says stop. Two failures in a row
 * mean the node cut the tunnel.
 */
async function browse(c: Connected, spec: AgentSpec, mode: "offline" | "testnet", until: () => boolean): Promise<"stopped" | "cut_off"> {
  let failures = 0;
  for (let i = 0; !until(); i++) {
    const url = topicUrl(mode, spec.topics[i % spec.topics.length]!);
    try {
      const res = await fetch(url, { dispatcher: c.tunnel.dispatcher as Dispatcher, signal: AbortSignal.timeout(5000), headers: { "user-agent": "PayGuardDemo/0.1" } });
      await res.arrayBuffer();
      failures = 0;
    } catch {
      if (++failures >= 2) return "cut_off";
    }
    await sleep(spec.paceMs);
  }
  return "stopped";
}

async function status(c: Connected, reporter: Reporter, paid: bigint, nodeBilledBytes: bigint, receipts = 0) {
  const usedBytes = await c.tunnel.used().catch(() => 0n);
  reporter.status({ channelId: c.channelId, receipts, usedBytes, nodeBilledBytes, paid, budget: c.budget, pricePerMB: c.s.pricePerMB });
  return usedBytes;
}

async function settle(c: Connected, reporter: Reporter, signed: bigint, reason: string, receipts: number) {
  let closing = false;
  try {
    closing = (await sayGoodbye(c.s.receiptUrl, c.tunnel.dispatcher)).closing;
  } catch {
    // cut off: the node settles before expiry with the latest valid receipt it holds
  }
  await c.tunnel.down();
  reporter.send({ type: "stopped", reason, signed, receipts, closing });
  if (!closing) return;
  const settled = await c.vault.waitSettled(c.channelId, 5 * 60_000);
  if (settled?.kind === "closed") {
    reporter.send({ type: "settled", channelId: c.channelId, closeTx: settled.txHash, paidToProvider: settled.paidToProvider, refundedToUser: settled.refundedToUser });
  }
}

// ---------------------------------------------------------------- Mallory: forged receipts

/** Three ways to fake a receipt; the node must reject every one with bad_signature. */
async function forge(kind: number, ctx: VaultContext, channelId: bigint, amount: bigint, session: LocalAccount): Promise<{ label: string; amount: bigint; signature: Hex }> {
  if (kind === 0) {
    const stranger = privateKeyToAccount(generatePrivateKey());
    return { label: "signed by a stranger's key", amount, signature: await signReceipt(stranger, ctx, { channelId, cumulativeAmount: amount }) };
  }
  if (kind === 1) {
    // Sign a tiny amount, claim a large one.
    return { label: "amount changed after signing", amount, signature: await signReceipt(session, ctx, { channelId, cumulativeAmount: 1n }) };
  }
  // A valid signature's high-s twin: same key, but ECDSA.recover in close() rejects it.
  const sig = await signReceipt(session, ctx, { channelId, cumulativeAmount: amount });
  const s = hexToBigInt(slice(sig, 32, 64));
  const v = Number(hexToBigInt(slice(sig, 64, 65)));
  return { label: "high-s copy of a real signature", amount, signature: concat([slice(sig, 0, 32), numberToHex(N - s, { size: 32 }), numberToHex(v === 27 ? 28 : 27, { size: 1 })]) };
}

export async function forged(spec: AgentSpec, mode: "offline" | "testnet", keystore: string, passwordFile: string, reporter: Reporter) {
  const c = await connect(spec, keystore, passwordFile, reporter);
  let cut = false;
  const browsing = browse(c, spec, mode, () => cut).then((r) => (cut ||= r === "cut_off"));
  let sentAt = -MB;
  let refused = 0;
  while (!cut) {
    const used = await status(c, reporter, 0n, 0n);
    if (used - sentAt >= MB / 4n) {
      sentAt = used;
      const f = await forge(refused % 3, c.ctx, c.channelId, costOfBytes(used + MB / 2n, c.s.pricePerMB), c.session);
      try {
        await sendReceipt(c.s.receiptUrl, c.channelId, f.amount, f.signature, c.tunnel.dispatcher);
        reporter.send({ type: "alert", message: `the node ACCEPTED a forged receipt (${f.label})` });
      } catch (err) {
        const code = err instanceof NodeError ? err.code : "no answer";
        if (code === "wrong_channel" || code === "no answer") cut = true;
        else reporter.send({ type: "refused", code, attempt: f.label, count: ++refused });
      }
    }
    await sleep(300);
  }
  await browsing;
  const used = await status(c, reporter, 0n, 0n);
  reporter.send({ type: "cut_off", usedBytes: used, paid: 0n, note: "no valid receipt: the node can collect nothing, and the deposit is refundable after expiry" });
  await c.tunnel.down();
}

// ---------------------------------------------------------------- Trudy: stops paying

export async function nopay(spec: AgentSpec, mode: "offline" | "testnet", keystore: string, passwordFile: string, reporter: Reporter) {
  const c = await connect(spec, keystore, passwordFile, reporter);
  let stopBrowsing = false;
  let cutOff = false;
  const browsing = browse(c, spec, mode, () => stopBrowsing).then((r) => (cutOff ||= r === "cut_off"));
  let lastUsed = 0n;
  // Pays honestly for the first 1.5 MB...
  const honest = await payLoop(
    { tunnel: c.tunnel, session: c.session, ctx: c.ctx, channelId: c.channelId, receiptUrl: c.s.receiptUrl, policy: c.policy },
    {
      render: false,
      onReady: () => reporter.send({ type: "ready", channelId: c.channelId }),
      onStatus: (s) => {
        lastUsed = s.usedBytes;
        reporter.status({ channelId: c.channelId, ...s });
      },
      stopReason: () => (lastUsed >= (MB * 3n) / 2n ? "stops paying on purpose" : undefined),
    },
  );
  reporter.send({ type: "stopped_paying", signed: honest.signed, receipts: honest.receipts, usedBytes: lastUsed });

  // ...then keeps using the tunnel without paying, until the node cuts it off.
  while (!cutOff) {
    await status(c, reporter, honest.signed, 0n, honest.receipts);
    await sleep(500);
  }
  const used = await status(c, reporter, honest.signed, 0n, honest.receipts);
  reporter.send({ type: "cut_off", usedBytes: used, paid: honest.signed, receipts: honest.receipts, note: "the node keeps the last valid receipt and settles with it" });

  // Reconnecting without a receipt that covers the debt must be refused.
  try {
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = await signSession(c.session, c.ctx, { channelId: c.channelId, wgPublicKey: wgKeyToBytes32(c.wg.publicKey), issuedAt: BigInt(issuedAt) });
    await openSession(NODE_URL, { channelId: c.channelId, wgPublicKey: c.wg.publicKey, issuedAt, signature });
    reporter.send({ type: "alert", message: "the node let a client with unpaid debt reconnect" });
  } catch (err) {
    reporter.send({ type: "refused", code: err instanceof NodeError ? err.code : String(err), attempt: "reconnect without paying the debt" });
  }
  stopBrowsing = true;
  await browsing;
  await c.tunnel.down();
  const settled = await c.vault.waitSettled(c.channelId, 60_000);
  if (settled?.kind === "closed") {
    reporter.send({ type: "settled", channelId: c.channelId, closeTx: settled.txHash, paidToProvider: settled.paidToProvider, refundedToUser: settled.refundedToUser });
  }
}

// ---------------------------------------------------------------- Eve: a second WireGuard key

export async function twokeys(spec: AgentSpec, mode: "offline" | "testnet", keystore: string, passwordFile: string, reporter: Reporter) {
  const c = await connect(spec, keystore, passwordFile, reporter);
  let stopBrowsing = false;
  const browsing = browse(c, spec, mode, () => stopBrowsing);
  let attacked = false;
  let lastUsed = 0n;
  // With the channel's own session key, try to bind a second WireGuard key: a thief with a copied
  // session key would do exactly this to ride on someone else's deposit.
  const attack = async () => {
    const other = generateWgKeyPair();
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = await signSession(c.session, c.ctx, { channelId: c.channelId, wgPublicKey: wgKeyToBytes32(other.publicKey), issuedAt: BigInt(issuedAt) });
    try {
      await openSession(NODE_URL, { channelId: c.channelId, wgPublicKey: other.publicKey, issuedAt, signature });
      reporter.send({ type: "alert", message: "the node bound a second WireGuard key to one channel" });
    } catch (err) {
      reporter.send({ type: "refused", code: err instanceof NodeError ? err.code : String(err), attempt: "second WireGuard key on the same channel" });
    }
  };
  const result = await payLoop(
    { tunnel: c.tunnel, session: c.session, ctx: c.ctx, channelId: c.channelId, receiptUrl: c.s.receiptUrl, policy: c.policy },
    {
      render: false,
      onReady: () => reporter.send({ type: "ready", channelId: c.channelId }),
      onStatus: (s) => {
        lastUsed = s.usedBytes;
        reporter.status({ channelId: c.channelId, ...s });
        if (!attacked && s.usedBytes >= MB) {
          attacked = true;
          void attack();
        }
      },
      stopReason: () => (attacked && lastUsed >= 2n * MB ? "the attack was refused; leaving honestly" : undefined),
    },
  );
  stopBrowsing = true;
  await browsing;
  reporter.send({ type: "status", channelId: c.channelId, receipts: result.receipts, usedBytes: result.usedBytes, nodeBilledBytes: result.nodeBilledBytes, paid: result.signed });
  await settle(c, reporter, result.signed, result.reason, result.receipts);
}
