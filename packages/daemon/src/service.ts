// The daemon's behaviour: admits peers, takes receipts, meters, follows vault events and settles.
// It talks to the outside only through Store, WireGuard and ChainPort, so tests can run it against
// a fake WireGuard and a local anvil chain.
import { type Address, type Hex, isAddressEqual } from "viem";
import {
  type ErrorCode,
  type GoodbyeResponseWire,
  type InfoResponseWire,
  type ReceiptRequest,
  type ReceiptResponseWire,
  type SessionRequest,
  type SessionResponseWire,
  type VaultContext,
  BILLING_DESCRIPTION,
  BYTES_PER_MB,
  TUSD8_DECIMALS,
  SignatureError,
  bytes32ToWgKey,
  hashReceipt,
  recoverSessionSigner,
  wgKeyToBytes32,
} from "@payguard/protocol";
import { type ChainPort, type VaultEvent } from "./chain.ts";
import { type Logger } from "./log.ts";
import { type Counters, type CreditTerms, type MeterState, account, advance, assess, freshMeter, rebaseline } from "./meter.ts";
import { type Timing, allocateTunnelIp, canAdmit, closeDue, decideBinding, isFresh } from "./policy.ts";
import { checkReceipt } from "./receipts.ts";
import { type ChannelRecord, type SessionRecord, Store } from "./store.ts";
import { type WireGuard } from "./wg.ts";

export type ServiceConfig = {
  token: Address;
  deployBlock: bigint;
  confirmations: number;
  logChunkBlocks: number;
  pricePerMB: bigint;
  creditBytes: bigint;
  meterIntervalSec: number;
  peerRateBytesPerSec: bigint;
  timing: Timing;
  alarmBeforeExpirySec: number;
  replaceAfterSec: number;
  maxPeers: number;
  wgEndpoint: string;
  receiptUrl: string;
  sweepTo: Address;
  sweepThreshold: bigint;
  lowGasWarnWei: bigint;
};

export type ServiceDeps = {
  config: ServiceConfig;
  ctx: VaultContext;
  store: Store;
  wg: WireGuard;
  chain: ChainPort;
  log: Logger;
  /** Wall clock in milliseconds. */
  clock?: () => number;
};

/** How stale the counters behind a receipt response may be. */
const LIVE_BILLING_MAX_AGE_MS = 250;

const HTTP_STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  rate_limited: 429,
  capacity: 503,
  stale_session: 401,
  bad_signature: 401,
  unknown_channel: 404,
  not_our_channel: 403,
  channel_closing: 409,
  channel_bound_to_other_key: 409,
  key_bound_elsewhere: 409,
  debt_unpaid: 402,
  receipt_not_monotonic: 409,
  receipt_exceeds_deposit: 422,
  wrong_channel: 403,
  internal: 500,
};

/** An error the API returns to the client as { error, message }. */
export class ServiceError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
    this.status = HTTP_STATUS[code];
  }
}

export class Service {
  private readonly cfg: ServiceConfig;
  private readonly ctx: VaultContext;
  private readonly store: Store;
  private readonly wg: WireGuard;
  private readonly chain: ChainPort;
  private readonly log: Logger;
  private readonly clock: () => number;
  private readonly lock = new KeyedLock();

  private serverKey = "";
  /** Latest block timestamp seen. close() is judged by block time, which can run ahead of ours. */
  private chainTimeSec = 0;
  /** Channels that must close before expiry (deposit used up). */
  private readonly closeRequested = new Set<bigint>();
  /** One-off log lines already written, so loops do not repeat them every few seconds. */
  private readonly noted = new Set<string>();
  private sweepTx: Hex | undefined;
  private transferCache: { atMs: number; data: Promise<Map<string, Counters>> } | undefined;
  private lastGasWarnMs = 0;

  constructor(deps: ServiceDeps) {
    this.cfg = deps.config;
    this.ctx = deps.ctx;
    this.store = deps.store;
    this.wg = deps.wg;
    this.chain = deps.chain;
    this.log = deps.log;
    this.clock = deps.clock ?? Date.now;
  }

  get provider(): Address {
    return this.chain.account;
  }

  nowSec(): number {
    return Math.max(Math.floor(this.clock() / 1000), this.chainTimeSec);
  }

  // ---------------------------------------------------------------- startup

  /** Refuses to start against the wrong chain or vault, then catches up and repairs state. */
  async start(): Promise<void> {
    const chainId = await this.chain.chainId();
    if (chainId !== this.ctx.chainId) throw new Error(`RPC is chain ${chainId}, config says ${this.ctx.chainId}`);
    const token = await this.chain.vaultToken();
    if (!isAddressEqual(token, this.cfg.token)) throw new Error(`vault token is ${token}, config says ${this.cfg.token}`);
    const probe = { channelId: 1n, cumulativeAmount: 1n };
    if ((await this.chain.hashReceipt(probe.channelId, probe.cumulativeAmount)) !== hashReceipt(this.ctx, probe)) {
      throw new Error("local receipt hashing does not match the vault's hashReceipt()");
    }
    this.serverKey = await this.wg.publicKey();
    this.log.info("starting", { provider: this.provider, sweepTo: this.cfg.sweepTo, vault: this.ctx.vault, chainId });

    await this.syncEvents();
    await this.restoreReceiptBackups();
    await this.reconcilePeers();
  }

  private async restoreReceiptBackups(): Promise<void> {
    for (const b of this.store.readReceiptBackups()) {
      if (b.chainId !== this.ctx.chainId || !isAddressEqual(b.vault as Address, this.ctx.vault)) continue;
      const channel = this.store.getChannel(BigInt(b.channelId));
      if (!channel) continue;
      const receipt = { channelId: channel.id, cumulativeAmount: BigInt(b.cumulativeAmount), signature: b.signature as Hex };
      const held = this.store.getReceipt(channel.id)?.amount ?? 0n;
      const check = await checkReceipt(this.ctx, channel, held, receipt);
      if (check.kind === "accept") {
        this.store.saveReceipt({ channelId: channel.id, amount: receipt.cumulativeAmount, signature: receipt.signature }, this.clock());
        this.log.warn("restored a receipt from backup", { channelId: channel.id, amount: receipt.cumulativeAmount });
      }
    }
  }

  /** Makes `wg0` match the database: active sessions have a peer, nothing else does. */
  async reconcilePeers(): Promise<void> {
    const present = await this.wg.peers();
    const wanted = new Map(this.store.sessionsIn("active").map((s) => [bytes32ToWgKey(s.wgKey), s]));
    for (const key of present) {
      if (!wanted.has(key)) {
        await this.removePeer(key);
        this.log.warn("removed a peer with no active session", { key });
      }
    }
    for (const [key, s] of wanted) {
      if (!present.has(key)) await this.readdPeer(key, s);
    }
  }

  private async readdPeer(key: string, s: SessionRecord): Promise<void> {
    await this.addPeer(key, s.tunnelIp);
    this.store.saveMeters(new Map([[s.channelId, rebaseline(this.store.getMeter(s.channelId) ?? freshMeter())]]));
    this.log.warn("re-added a missing peer", { channelId: s.channelId });
  }

  // ---------------------------------------------------------------- GET /v1/info

  info(): InfoResponseWire {
    return {
      chainId: this.ctx.chainId,
      vault: this.ctx.vault,
      provider: this.provider,
      token: { address: this.cfg.token, symbol: "tUSD8", decimals: TUSD8_DECIMALS },
      pricePerMB: this.cfg.pricePerMB.toString(),
      billing: {
        bytesPerMB: BYTES_PER_MB.toString(),
        directions: "rx+tx",
        counted: BILLING_DESCRIPTION,
        creditBytes: this.cfg.creditBytes.toString(),
        meterIntervalSec: this.cfg.meterIntervalSec,
        peerRateBytesPerSec: this.cfg.peerRateBytesPerSec.toString(),
      },
      minRemainingSec: this.cfg.timing.closeMarginSec + this.cfg.timing.minSessionSec,
      closeMarginSec: this.cfg.timing.closeMarginSec,
    };
  }

  // ---------------------------------------------------------------- POST /v1/session

  async session(req: SessionRequest): Promise<SessionResponseWire> {
    if (!isFresh(req.issuedAt, Math.floor(this.clock() / 1000), this.cfg.timing)) {
      throw new ServiceError("stale_session", "issuedAt is too far from the server clock");
    }
    const wgKey = wgKeyToBytes32(req.wgPublicKey);

    // Recover the signer before any RPC call, so junk requests cost no chain reads.
    let signer: Address;
    try {
      signer = await recoverSessionSigner(this.ctx, { channelId: req.channelId, wgPublicKey: wgKey, issuedAt: BigInt(req.issuedAt) }, req.signature);
    } catch (err) {
      if (err instanceof SignatureError) throw new ServiceError("bad_signature", err.message);
      throw new ServiceError("bad_signature", "signature does not recover");
    }

    return this.lock.run(req.channelId.toString(), async () => {
      const channel = await this.loadChannel(req.channelId);
      if (!isAddressEqual(signer, channel.signer)) throw new ServiceError("bad_signature", "not signed by the channel's session key");
      if (!canAdmit(channel.expiry, this.nowSec(), this.cfg.timing)) {
        throw new ServiceError("channel_closing", "too little time left before expiry");
      }
      if (req.latestReceipt) await this.takeReceipt(channel, req.latestReceipt);

      const existing = this.store.getSession(channel.id);
      const keyHolder = this.store.liveSessionByKey(wgKey);
      const decision = decideBinding(channel.id, wgKey, existing, keyHolder);
      if (decision.kind === "reject") throw new ServiceError(decision.error, "WireGuard key binding refused");

      const key = req.wgPublicKey;
      let session: SessionRecord;
      if (decision.kind === "new") {
        if (this.store.sessionsIn("active").length >= this.cfg.maxPeers) throw new ServiceError("capacity", "server is full");
        const tunnelIp = allocateTunnelIp(this.store.usedTunnelIps());
        if (tunnelIp === null) throw new ServiceError("capacity", "no tunnel address left");
        session = { channelId: channel.id, wgKey, tunnelIp, pricePerMB: this.cfg.pricePerMB, state: "active", createdAtMs: this.clock() };
        this.store.createSession(session, freshMeter());
        await this.addPeer(key, tunnelIp);
        this.log.info("session started", { channelId: channel.id, tunnelIp });
      } else {
        session = existing!;
        if (decision.wasCutOff) {
          const meter = this.store.getMeter(channel.id) ?? freshMeter();
          const paid = this.store.getReceipt(channel.id)?.amount ?? 0n;
          if (assess(meter, paid, this.terms(session, channel), this.clock()).verdict.kind !== "ok") {
            throw new ServiceError("debt_unpaid", "send a receipt covering the traffic already used");
          }
          this.store.setSessionState(channel.id, "active");
          session = { ...session, state: "active" };
        }
        if (!(await this.wg.peers()).has(key)) {
          await this.addPeer(key, session.tunnelIp);
          const meter = this.store.getMeter(channel.id) ?? freshMeter();
          this.store.saveMeters(new Map([[channel.id, { ...rebaseline(meter), graceStartedAtMs: null }]]));
        }
        this.log.info("session resumed", { channelId: channel.id, wasCutOff: decision.wasCutOff });
      }

      return {
        serverPublicKey: this.serverKey,
        endpoint: this.cfg.wgEndpoint,
        clientAddress: session.tunnelIp,
        pricePerMB: session.pricePerMB.toString(),
        creditBytes: this.cfg.creditBytes.toString(),
        meterIntervalSec: this.cfg.meterIntervalSec,
        receiptUrl: this.cfg.receiptUrl,
      };
    });
  }

  /**
   * The channel as the chain has it right now. The event cache may lag by `confirmations` blocks,
   * so the authoritative read is vault.channels(id), and the cache is filled from it if needed.
   */
  private async loadChannel(id: bigint): Promise<ChannelRecord> {
    const onchain = await this.chain.readChannel(id);
    if (!onchain) throw new ServiceError("unknown_channel", "channel is not open");
    if (!isAddressEqual(onchain.provider, this.provider)) throw new ServiceError("not_our_channel", "channel pays another provider");
    let channel = this.store.getChannel(id);
    if (!channel) {
      channel = { id, user: onchain.user, signer: onchain.signer, deposit: onchain.deposit, expiry: onchain.expiry, status: "open", openedBlock: 0n };
      this.store.saveChannel(channel);
    }
    if (channel.status !== "open") throw new ServiceError("unknown_channel", "channel is not open");
    return channel;
  }

  // ---------------------------------------------------------------- POST /v1/receipt (tunnel only)

  async receipt(sourceIp: string, req: ReceiptRequest): Promise<ReceiptResponseWire> {
    const session = this.store.liveSessionByIp(sourceIp);
    if (!session || session.state !== "active") throw new ServiceError("wrong_channel", "no active session for this tunnel address");
    return this.lock.run(session.channelId.toString(), async () => {
      const channel = this.store.getChannel(session.channelId);
      if (!channel || channel.status !== "open") throw new ServiceError("unknown_channel", "channel is not open");
      const held = await this.takeReceipt(channel, req);
      // Bill as of now, not as of the last metering tick: at 50 Mbit/s a tick-old figure lags by
      // megabytes, and the client caps its payments by what we report (DAEMON.md: Receipts).
      let meter = this.store.getMeter(channel.id) ?? freshMeter();
      const reading = (await this.transfer(LIVE_BILLING_MAX_AGE_MS)).get(bytes32ToWgKey(session.wgKey));
      if (reading) {
        meter = advance(meter, reading);
        this.store.saveMeters(new Map([[channel.id, meter]]));
      }
      const a = account(meter, held, this.terms(session, channel));
      return {
        acceptedAmount: held.toString(),
        billedBytes: a.billedBytes.toString(),
        owedAmount: a.owedAmount.toString(),
        creditLeftBytes: a.creditLeftBytes.toString(),
      };
    });
  }

  // ---------------------------------------------------------------- POST /v1/goodbye (tunnel only)

  /**
   * The client is leaving. Settle now with the latest receipt, so the user gets the rest of the
   * deposit back in minutes instead of at expiry. Only the tunnel's own peer can ask.
   */
  async goodbye(sourceIp: string): Promise<GoodbyeResponseWire> {
    const session = this.store.liveSessionByIp(sourceIp);
    if (!session || session.state !== "active") throw new ServiceError("wrong_channel", "no active session for this tunnel address");
    return this.lock.run(session.channelId.toString(), async () => {
      // The peer stays until the next settlement pass (seconds away) removes it and closes: removing
      // it here would drop this very answer inside the tunnel, and the client would never learn
      // that the channel is closing.
      this.closeRequested.add(session.channelId);
      const held = this.store.getReceipt(session.channelId)?.amount ?? 0n;
      this.log.info("client said goodbye", { channelId: session.channelId, closing: held > 0n });
      return { closing: held > 0n };
    });
  }

  /** Validates and stores a receipt; returns the amount now held. Stored = fsync'd before this returns. */
  private async takeReceipt(channel: ChannelRecord, req: ReceiptRequest): Promise<bigint> {
    const held = this.store.getReceipt(channel.id)?.amount ?? 0n;
    const check = await checkReceipt(this.ctx, channel, held, req);
    if (check.kind === "reject") throw new ServiceError(check.error, check.message);
    if (check.kind === "accept") {
      this.store.saveReceipt({ channelId: channel.id, amount: req.cumulativeAmount, signature: req.signature }, this.clock());
      if (req.cumulativeAmount === channel.deposit) this.log.info("receipt covers the whole deposit", { channelId: channel.id });
    }
    return this.store.getReceipt(channel.id)?.amount ?? 0n;
  }

  // ---------------------------------------------------------------- metering loop

  async meterTick(): Promise<void> {
    const nowMs = this.clock();
    const transfer = await this.transfer(0);
    const updated = new Map<bigint, MeterState>();
    const cut: Array<{ session: SessionRecord; reason: string }> = [];

    for (const session of this.store.sessionsIn("active")) {
      const key = bytes32ToWgKey(session.wgKey);
      const reading = transfer.get(key);
      if (!reading) {
        await this.readdPeer(key, session);
        continue;
      }
      const channel = this.store.getChannel(session.channelId)!;
      const paid = this.store.getReceipt(session.channelId)?.amount ?? 0n;
      const { verdict, state } = assess(advance(this.store.getMeter(session.channelId) ?? freshMeter(), reading), paid, this.terms(session, channel), nowMs);
      updated.set(session.channelId, state);
      if (verdict.kind === "cut_off") cut.push({ session, reason: verdict.reason });
    }
    // Billing first: the bytes are saved even if removing a peer below fails.
    this.store.saveMeters(updated);

    for (const { session, reason } of cut) {
      await this.removePeer(bytes32ToWgKey(session.wgKey));
      this.store.setSessionState(session.channelId, "cut_off");
      if (reason === "deposit_exhausted") this.closeRequested.add(session.channelId);
      this.log.warn("peer cut off", { channelId: session.channelId, reason, billedBytes: updated.get(session.channelId)?.billedBytes });
    }
  }

  // Every peer change goes through these two, so a cached counter reading from before the change
  // (when WireGuard's counters for that key were different) is never billed against the new state.
  private async addPeer(key: string, tunnelIp: string): Promise<void> {
    this.transferCache = undefined;
    await this.wg.addPeer(key, tunnelIp);
    this.transferCache = undefined;
  }

  private async removePeer(key: string): Promise<void> {
    this.transferCache = undefined;
    await this.wg.removePeer(key);
    this.transferCache = undefined;
  }

  /** wg0's counters at most `maxAgeMs` old; concurrent callers share one `wg show`. */
  private transfer(maxAgeMs: number): Promise<Map<string, Counters>> {
    const now = this.clock();
    if (this.transferCache && now - this.transferCache.atMs <= maxAgeMs) return this.transferCache.data;
    const data = this.wg.transfer();
    this.transferCache = { atMs: now, data };
    data.catch(() => {
      if (this.transferCache?.data === data) this.transferCache = undefined;
    });
    return data;
  }

  private terms(session: SessionRecord, channel: ChannelRecord): CreditTerms {
    return {
      pricePerMB: session.pricePerMB,
      creditBytes: this.cfg.creditBytes,
      deposit: channel.deposit,
      graceMs: this.cfg.meterIntervalSec * 1000,
    };
  }

  // ---------------------------------------------------------------- vault events

  async syncEvents(): Promise<void> {
    const head = await this.chain.head();
    this.chainTimeSec = Math.max(this.chainTimeSec, head.timestamp);
    const target = head.number - BigInt(this.cfg.confirmations);
    let from = (this.store.getCursor() ?? this.cfg.deployBlock - 1n) + 1n;
    while (from <= target) {
      const to = from + BigInt(this.cfg.logChunkBlocks) - 1n < target ? from + BigInt(this.cfg.logChunkBlocks) - 1n : target;
      for (const event of await this.chain.vaultEvents(from, to)) await this.apply(event);
      this.store.setCursor(to);
      from = to + 1n;
    }
  }

  private async apply(e: VaultEvent): Promise<void> {
    if (e.kind === "opened") {
      if (!isAddressEqual(e.provider, this.provider)) return;
      this.store.saveChannel({ id: e.channelId, user: e.user, signer: e.signer, deposit: e.deposit, expiry: e.expiry, status: "open", openedBlock: e.blockNumber });
      this.log.info("channel opened", { channelId: e.channelId, deposit: e.deposit, expiry: e.expiry });
      return;
    }
    const channel = this.store.getChannel(e.channelId);
    if (!channel || channel.status !== "open") return;
    const session = this.store.getSession(e.channelId);
    if (session && session.state === "active") await this.removePeer(bytes32ToWgKey(session.wgKey));
    this.store.finishChannel(e.channelId, e.kind);
    this.closeRequested.delete(e.channelId);
    const close = this.store.getClose(e.channelId);
    if (close && close.status === "pending") this.store.saveClose({ ...close, status: "mined", updatedAtMs: this.clock() });
    if (e.kind === "closed") {
      this.log.info("channel closed", { channelId: e.channelId, paidToProvider: e.paidToProvider, refundedToUser: e.refundedToUser });
    } else {
      this.log.warn("channel refunded to the user", { channelId: e.channelId });
    }
  }

  // ---------------------------------------------------------------- settlement

  async settle(): Promise<void> {
    for (const channel of this.store.openChannels()) {
      try {
        await this.settleChannel(channel);
      } catch (err) {
        this.log.error("settlement step failed", { channelId: channel.id, err: String(err) });
      }
    }
    await this.maybeSweep();
    await this.checkGas();
  }

  private async settleChannel(channel: ChannelRecord): Promise<void> {
    const now = this.nowSec();
    const receipt = this.store.getReceipt(channel.id);
    const due =
      closeDue(channel.expiry, now, this.cfg.timing) ||
      this.closeRequested.has(channel.id) ||
      (receipt !== undefined && receipt.amount === channel.deposit);
    if (!due) return;

    const session = this.store.getSession(channel.id);
    if (session && session.state !== "ended") {
      if (session.state === "active") await this.removePeer(bytes32ToWgKey(session.wgKey));
      this.store.setSessionState(channel.id, "ended");
      this.log.info("service stopped for settlement", { channelId: channel.id });
    }
    if (now >= channel.expiry) {
      this.noteOnce(`expired:${channel.id}`, () => this.log.error("channel expired before close; the provider cannot collect", { channelId: channel.id }));
      return;
    }
    if (!receipt || receipt.amount === 0n) {
      this.noteOnce(`noreceipt:${channel.id}`, () => this.log.info("nothing to collect; the user refunds after expiry", { channelId: channel.id }));
      return;
    }
    if (now >= channel.expiry - this.cfg.alarmBeforeExpirySec) {
      this.log.error("ALARM: channel still open close to expiry", { channelId: channel.id, secondsLeft: channel.expiry - now });
    }

    const pending = this.store.getClose(channel.id);
    let opts: { nonce?: number; gasPrice?: bigint } = {};
    if (pending) {
      if (pending.status === "mined") return; // waiting for ChannelClosed
      if (pending.status === "pending") {
        const status = await this.chain.txStatus(pending.txHash);
        if (status !== "pending") {
          this.store.saveClose({ ...pending, status: status === "success" ? "mined" : "failed", updatedAtMs: this.clock() });
          if (status === "reverted") this.log.error("close reverted", { channelId: channel.id, txHash: pending.txHash });
          return;
        }
        if (this.clock() - pending.updatedAtMs < this.cfg.replaceAfterSec * 1000) return;
        opts = { nonce: pending.nonce, gasPrice: (pending.gasPrice * 125n) / 100n }; // replace: same nonce, +25% gas
        this.log.warn("replacing a stuck close", { channelId: channel.id, txHash: pending.txHash });
      } else if (pending.amount >= receipt.amount) {
        return; // failed before with this receipt; retrying would fail the same way
      }
    }

    const sim = await this.chain.simulateClose(channel.id, receipt.amount, receipt.signature);
    if (!sim.ok) {
      this.log.error("close would revert", { channelId: channel.id, reason: sim.reason });
      return;
    }
    const tx = await this.chain.signClose(channel.id, receipt.amount, receipt.signature, opts);
    // Stored before broadcast: after a crash the hash tells us whether this close happened.
    this.store.saveClose({ channelId: channel.id, amount: receipt.amount, txHash: tx.hash, nonce: tx.nonce, gasPrice: tx.gasPrice, status: "pending", updatedAtMs: this.clock() });
    await this.chain.broadcast(tx);
    this.log.info("close sent", { channelId: channel.id, amount: receipt.amount, txHash: tx.hash });
  }

  private async maybeSweep(): Promise<void> {
    if (this.sweepTx) {
      const status = await this.chain.txStatus(this.sweepTx);
      if (status === "pending") return;
      if (status === "reverted") this.log.error("sweep reverted", { txHash: this.sweepTx });
      this.sweepTx = undefined;
    }
    const balance = await this.chain.tokenBalance(this.provider);
    if (balance === 0n || balance < this.cfg.sweepThreshold) return;
    const tx = await this.chain.signTokenTransfer(this.cfg.sweepTo, balance);
    this.sweepTx = tx.hash;
    await this.chain.broadcast(tx);
    this.log.info("earnings swept", { amount: balance, to: this.cfg.sweepTo, txHash: tx.hash });
  }

  private async checkGas(): Promise<void> {
    if (this.clock() - this.lastGasWarnMs < 10 * 60_000) return;
    const balance = await this.chain.nativeBalance(this.provider);
    if (balance < this.cfg.lowGasWarnWei) {
      this.lastGasWarnMs = this.clock();
      this.log.warn("node is low on gas; top it up from the provider wallet", { balanceWei: balance, node: this.provider });
    }
  }

  private noteOnce(key: string, write: () => void): void {
    if (this.noted.has(key)) return;
    this.noted.add(key);
    write();
  }
}

/** Runs async work one at a time per key (here: per channel), so concurrent requests cannot interleave. */
class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    const tail = previous.then(() => done);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
