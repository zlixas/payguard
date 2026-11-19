// SQLite persistence. Everything that must survive a restart lives here, above all the latest receipt
// per channel: it is the provider's money. Amounts are stored as decimal TEXT (uint256 does not fit
// SQLite's 64-bit INTEGER) and compared as bigints in code.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Address, type Hex, getAddress } from "viem";
import { type VaultContext } from "@payguard/protocol";
import { type MeterState } from "./meter.ts";
import { type SessionState } from "./policy.ts";

export type ChannelStatus = "open" | "closed" | "refunded";

export type ChannelRecord = {
  id: bigint;
  user: Address;
  signer: Address;
  deposit: bigint;
  expiry: number;
  status: ChannelStatus;
  openedBlock: bigint;
};

export type SessionRecord = {
  channelId: bigint;
  wgKey: Hex;
  tunnelIp: string;
  pricePerMB: bigint;
  state: SessionState;
  createdAtMs: number;
};

export type StoredReceipt = { channelId: bigint; amount: bigint; signature: Hex };

export type CloseStatus = "pending" | "mined" | "failed";

export type CloseRecord = {
  channelId: bigint;
  amount: bigint;
  txHash: Hex;
  nonce: number;
  gasPrice: bigint;
  status: CloseStatus;
  updatedAtMs: number;
};

const SCHEMA_VERSION = "1";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (
  id           TEXT PRIMARY KEY,
  user         TEXT NOT NULL,
  signer       TEXT NOT NULL,
  deposit      TEXT NOT NULL,
  expiry       INTEGER NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('open', 'closed', 'refunded')),
  opened_block TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  channel_id    TEXT PRIMARY KEY REFERENCES channels(id),
  wg_key        TEXT NOT NULL,
  tunnel_ip     TEXT NOT NULL,
  price_per_mb  TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('active', 'cut_off', 'ended')),
  created_at_ms INTEGER NOT NULL
);
-- A WireGuard key and a tunnel address can each belong to one live session at a time.
CREATE UNIQUE INDEX IF NOT EXISTS sessions_live_key ON sessions(wg_key) WHERE state <> 'ended';
CREATE UNIQUE INDEX IF NOT EXISTS sessions_live_ip ON sessions(tunnel_ip) WHERE state <> 'ended';
CREATE TABLE IF NOT EXISTS receipts (
  channel_id     TEXT PRIMARY KEY REFERENCES channels(id),
  amount         TEXT NOT NULL,
  signature      TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meters (
  channel_id          TEXT PRIMARY KEY REFERENCES sessions(channel_id),
  last_rx             TEXT NOT NULL,
  last_tx             TEXT NOT NULL,
  billed_bytes        TEXT NOT NULL,
  grace_started_at_ms INTEGER
);
CREATE TABLE IF NOT EXISTS closes (
  channel_id    TEXT PRIMARY KEY REFERENCES channels(id),
  amount        TEXT NOT NULL,
  tx_hash       TEXT NOT NULL,
  nonce         INTEGER NOT NULL,
  gas_price     TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending', 'mined', 'failed')),
  updated_at_ms INTEGER NOT NULL
);
`;

type Row = Record<string, unknown>;

export class Store {
  private readonly db: DatabaseSync;
  private readonly ctx: VaultContext;
  private readonly backupDir: string | undefined;

  private constructor(db: DatabaseSync, ctx: VaultContext, backupDir: string | undefined) {
    this.db = db;
    this.ctx = ctx;
    this.backupDir = backupDir;
  }

  /**
   * Opens (or creates) the database. It is tied to one vault on one chain: opening it for another
   * deployment throws, so a demo database can never be mixed up with the testnet one.
   * `backupDir`, when set, gets a JSON copy of every accepted receipt.
   */
  static open(path: string, ctx: VaultContext, backupDir?: string): Store {
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    db.exec(SCHEMA);
    if (backupDir) mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const store = new Store(db, ctx, backupDir);
    store.bindDeployment();
    return store;
  }

  close(): void {
    this.db.close();
  }

  private bindDeployment(): void {
    const expected = { schema: SCHEMA_VERSION, chainId: String(this.ctx.chainId), vault: getAddress(this.ctx.vault) };
    for (const [key, value] of Object.entries(expected)) {
      const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
      if (row === undefined) this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(key, value);
      else if (row.value !== value) throw new Error(`database belongs to ${key} ${String(row.value)}, not ${value}`);
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ---------------------------------------------------------------- event cursor

  /** The last block whose vault events are fully processed. */
  getCursor(): bigint | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'cursor'").get() as Row | undefined;
    return row === undefined ? undefined : BigInt(row.value as string);
  }

  setCursor(block: bigint): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('cursor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(block.toString());
  }

  // ---------------------------------------------------------------- channels

  /** Records a ChannelOpened event. Replaying the same event is a no-op. */
  saveChannel(ch: ChannelRecord): void {
    this.db
      .prepare(
        `INSERT INTO channels (id, user, signer, deposit, expiry, status, opened_block) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(ch.id.toString(), ch.user, ch.signer, ch.deposit.toString(), ch.expiry, ch.status, ch.openedBlock.toString());
  }

  /** Records a ChannelClosed / ChannelRefunded event and ends the channel's session. */
  finishChannel(id: bigint, status: Exclude<ChannelStatus, "open">): void {
    this.tx(() => {
      this.db.prepare("UPDATE channels SET status = ? WHERE id = ?").run(status, id.toString());
      this.db.prepare("UPDATE sessions SET state = 'ended' WHERE channel_id = ?").run(id.toString());
    });
  }

  getChannel(id: bigint): ChannelRecord | undefined {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(id.toString()) as Row | undefined;
    return row && toChannel(row);
  }

  openChannels(): ChannelRecord[] {
    return (this.db.prepare("SELECT * FROM channels WHERE status = 'open'").all() as Row[]).map(toChannel);
  }

  // ---------------------------------------------------------------- sessions and meters

  getSession(channelId: bigint): SessionRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE channel_id = ?").get(channelId.toString()) as Row | undefined;
    return row && toSession(row);
  }

  /** The live (active or cut off) session using this WireGuard key, if any. */
  liveSessionByKey(wgKey: Hex): SessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE wg_key = ? AND state <> 'ended'")
      .get(wgKey.toLowerCase()) as Row | undefined;
    return row && toSession(row);
  }

  liveSessionByIp(tunnelIp: string): SessionRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE tunnel_ip = ? AND state <> 'ended'").get(tunnelIp) as Row | undefined;
    return row && toSession(row);
  }

  sessionsIn(state: SessionState): SessionRecord[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE state = ?").all(state) as Row[]).map(toSession);
  }

  usedTunnelIps(): Set<string> {
    const rows = this.db.prepare("SELECT tunnel_ip FROM sessions WHERE state <> 'ended'").all() as Row[];
    return new Set(rows.map((r) => r.tunnel_ip as string));
  }

  /** Binds a WireGuard key to a channel and starts its meter at zero. */
  createSession(s: SessionRecord, meter: MeterState): void {
    this.tx(() => {
      this.db
        .prepare(
          "INSERT INTO sessions (channel_id, wg_key, tunnel_ip, price_per_mb, state, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(s.channelId.toString(), s.wgKey.toLowerCase(), s.tunnelIp, s.pricePerMB.toString(), s.state, s.createdAtMs);
      this.writeMeter(s.channelId, meter);
    });
  }

  setSessionState(channelId: bigint, state: SessionState): void {
    this.db.prepare("UPDATE sessions SET state = ? WHERE channel_id = ?").run(state, channelId.toString());
  }

  getMeter(channelId: bigint): MeterState | undefined {
    const row = this.db.prepare("SELECT * FROM meters WHERE channel_id = ?").get(channelId.toString()) as Row | undefined;
    if (!row) return undefined;
    return {
      last: { rx: BigInt(row.last_rx as string), tx: BigInt(row.last_tx as string) },
      billedBytes: BigInt(row.billed_bytes as string),
      graceStartedAtMs: row.grace_started_at_ms as number | null,
    };
  }

  /** Saves one metering tick for all peers in a single transaction. */
  saveMeters(meters: ReadonlyMap<bigint, MeterState>): void {
    this.tx(() => {
      for (const [channelId, meter] of meters) this.writeMeter(channelId, meter);
    });
  }

  private writeMeter(channelId: bigint, m: MeterState): void {
    this.db
      .prepare(
        `INSERT INTO meters (channel_id, last_rx, last_tx, billed_bytes, grace_started_at_ms) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (channel_id) DO UPDATE SET last_rx = excluded.last_rx, last_tx = excluded.last_tx,
           billed_bytes = excluded.billed_bytes, grace_started_at_ms = excluded.grace_started_at_ms`,
      )
      .run(channelId.toString(), m.last.rx.toString(), m.last.tx.toString(), m.billedBytes.toString(), m.graceStartedAtMs);
  }

  // ---------------------------------------------------------------- receipts

  getReceipt(channelId: bigint): StoredReceipt | undefined {
    const row = this.db.prepare("SELECT * FROM receipts WHERE channel_id = ?").get(channelId.toString()) as Row | undefined;
    return row && { channelId, amount: BigInt(row.amount as string), signature: row.signature as Hex };
  }

  /**
   * Stores a verified receipt if it is higher than the one held. Returns false (and writes nothing)
   * otherwise. When this returns, the receipt is on disk: SQLite has fsync'd the commit and the
   * backup file has been fsync'd and renamed into place. Only then may the daemon acknowledge it.
   */
  saveReceipt(receipt: StoredReceipt, nowMs: number): boolean {
    const saved = this.tx(() => {
      const held = this.getReceipt(receipt.channelId);
      if (held && held.amount >= receipt.amount) return false;
      this.db
        .prepare(
          `INSERT INTO receipts (channel_id, amount, signature, received_at_ms) VALUES (?, ?, ?, ?)
           ON CONFLICT (channel_id) DO UPDATE SET amount = excluded.amount, signature = excluded.signature,
             received_at_ms = excluded.received_at_ms`,
        )
        .run(receipt.channelId.toString(), receipt.amount.toString(), receipt.signature, nowMs);
      return true;
    });
    if (saved && this.backupDir) this.writeBackup(receipt);
    return saved;
  }

  private writeBackup(r: StoredReceipt): void {
    const body = JSON.stringify({
      chainId: this.ctx.chainId,
      vault: this.ctx.vault,
      channelId: r.channelId.toString(),
      cumulativeAmount: r.amount.toString(),
      signature: r.signature,
    });
    writeFileDurably(this.backupDir!, `${r.channelId}.json`, `${body}\n`);
  }

  /**
   * Receipts from the backup directory, as written. They are NOT verified here: a caller restoring
   * them must check the signature again, since anyone with disk access could have edited them.
   */
  readReceiptBackups(): Array<{ chainId: number; vault: string; channelId: string; cumulativeAmount: string; signature: string }> {
    if (!this.backupDir) return [];
    return readdirSync(this.backupDir)
      .filter((f) => /^[0-9]+\.json$/.test(f))
      .map((f) => JSON.parse(readFileSync(join(this.backupDir!, f), "utf8")));
  }

  // ---------------------------------------------------------------- close transactions

  saveClose(c: CloseRecord): void {
    this.db
      .prepare(
        `INSERT INTO closes (channel_id, amount, tx_hash, nonce, gas_price, status, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (channel_id) DO UPDATE SET amount = excluded.amount, tx_hash = excluded.tx_hash, nonce = excluded.nonce,
           gas_price = excluded.gas_price, status = excluded.status, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(c.channelId.toString(), c.amount.toString(), c.txHash, c.nonce, c.gasPrice.toString(), c.status, c.updatedAtMs);
  }

  getClose(channelId: bigint): CloseRecord | undefined {
    const row = this.db.prepare("SELECT * FROM closes WHERE channel_id = ?").get(channelId.toString()) as Row | undefined;
    return row && toClose(row);
  }

  closesIn(status: CloseStatus): CloseRecord[] {
    return (this.db.prepare("SELECT * FROM closes WHERE status = ?").all(status) as Row[]).map(toClose);
  }
}

/** Write to a temp file, fsync it, rename it over the target, then fsync the directory entry. */
function writeFileDurably(dir: string, name: string, content: string): void {
  const tmp = join(dir, `.${name}.tmp`);
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(dir, name));
  const dirFd = openSync(dir, "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function toChannel(row: Row): ChannelRecord {
  return {
    id: BigInt(row.id as string),
    user: row.user as Address,
    signer: row.signer as Address,
    deposit: BigInt(row.deposit as string),
    expiry: row.expiry as number,
    status: row.status as ChannelStatus,
    openedBlock: BigInt(row.opened_block as string),
  };
}

function toSession(row: Row): SessionRecord {
  return {
    channelId: BigInt(row.channel_id as string),
    wgKey: row.wg_key as Hex,
    tunnelIp: row.tunnel_ip as string,
    pricePerMB: BigInt(row.price_per_mb as string),
    state: row.state as SessionState,
    createdAtMs: row.created_at_ms as number,
  };
}

function toClose(row: Row): CloseRecord {
  return {
    channelId: BigInt(row.channel_id as string),
    amount: BigInt(row.amount as string),
    txHash: row.tx_hash as Hex,
    nonce: row.nonce as number,
    gasPrice: BigInt(row.gas_price as string),
    status: row.status as CloseStatus,
    updatedAtMs: row.updated_at_ms as number,
  };
}
