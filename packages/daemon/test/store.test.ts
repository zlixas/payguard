import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Hex } from "viem";
import { advance, freshMeter } from "../src/meter.ts";
import { type ChannelRecord, type SessionRecord, Store } from "../src/store.ts";

const ctx = { chainId: 44005, vault: "0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6" } as const;
const root = mkdtempSync(join(tmpdir(), "payguard-store-"));
after(() => rmSync(root, { recursive: true, force: true }));

let dirs = 0;
function freshPaths() {
  const dir = join(root, String(dirs++));
  mkdirSync(dir);
  return { db: join(dir, "daemon.db"), backups: join(dir, "receipts") };
}

const SIG: Hex = `0x${"11".repeat(65)}`;
const SIG2: Hex = `0x${"22".repeat(65)}`;
const KEY_A: Hex = `0x${"aa".repeat(32)}`;
const KEY_B: Hex = `0x${"bb".repeat(32)}`;

const channel = (id: bigint): ChannelRecord => ({
  id,
  user: "0x9d0D1b074F395F0960fC3f9BD9911b7b4bAAcAF2",
  signer: "0x587C9469cf517f1e2236f538115A675d8E5E10d7",
  deposit: 1_000_000n,
  expiry: 1_800_000_000,
  status: "open",
  openedBlock: 3_571_443n,
});

const session = (channelId: bigint, wgKey: Hex, tunnelIp: string): SessionRecord => ({
  channelId,
  wgKey,
  tunnelIp,
  pricePerMB: 1000n,
  state: "active",
  createdAtMs: 1,
});

test("the latest receipt, meter and cursor survive a restart", () => {
  const p = freshPaths();
  let store = Store.open(p.db, ctx, p.backups);
  store.saveChannel(channel(1n));
  store.createSession(session(1n, KEY_A, "10.8.0.2"), freshMeter());
  assert.equal(store.saveReceipt({ channelId: 1n, amount: 500_000n, signature: SIG }, 10), true);
  store.saveMeters(new Map([[1n, advance(freshMeter(), { rx: 3n, tx: 4n })]]));
  store.setCursor(3_571_500n);
  store.close();

  store = Store.open(p.db, ctx, p.backups);
  assert.deepEqual(store.getReceipt(1n), { channelId: 1n, amount: 500_000n, signature: SIG });
  assert.deepEqual(store.getMeter(1n), { last: { rx: 3n, tx: 4n }, billedBytes: 7n, graceStartedAtMs: null });
  assert.equal(store.getCursor(), 3_571_500n);
  assert.deepEqual(store.getChannel(1n), channel(1n));
  store.close();
});

test("only a higher receipt replaces the held one", () => {
  const p = freshPaths();
  const store = Store.open(p.db, ctx, p.backups);
  store.saveChannel(channel(1n));
  assert.equal(store.saveReceipt({ channelId: 1n, amount: 1000n, signature: SIG }, 1), true);
  assert.equal(store.saveReceipt({ channelId: 1n, amount: 1000n, signature: SIG2 }, 2), false);
  assert.equal(store.saveReceipt({ channelId: 1n, amount: 999n, signature: SIG2 }, 3), false);
  assert.deepEqual(store.getReceipt(1n), { channelId: 1n, amount: 1000n, signature: SIG });
  // Compared as numbers, not text: "9" > "10" as strings.
  assert.equal(store.saveReceipt({ channelId: 1n, amount: 10_000n, signature: SIG2 }, 4), true);
  assert.equal(store.saveReceipt({ channelId: 1n, amount: 9_999n, signature: SIG }, 5), false);
  store.close();
});

test("every accepted receipt is mirrored to a backup file", () => {
  const p = freshPaths();
  const store = Store.open(p.db, ctx, p.backups);
  store.saveChannel(channel(12n));
  store.saveReceipt({ channelId: 12n, amount: 2000n, signature: SIG }, 1);
  store.saveReceipt({ channelId: 12n, amount: 1000n, signature: SIG2 }, 2); // stale: file must not change

  const file = JSON.parse(readFileSync(join(p.backups, "12.json"), "utf8"));
  assert.deepEqual(file, { chainId: 44005, vault: ctx.vault, channelId: "12", cumulativeAmount: "2000", signature: SIG });
  assert.deepEqual(store.readReceiptBackups(), [file]);
  store.close();
});

test("a database is bound to one vault and chain", () => {
  const p = freshPaths();
  Store.open(p.db, ctx).close();
  assert.throws(() => Store.open(p.db, { ...ctx, chainId: 440050 }), /chainId/);
  assert.throws(() => Store.open(p.db, { ...ctx, vault: "0x0000000000000000000000000000000000000001" }), /vault/);
  Store.open(p.db, { ...ctx, vault: ctx.vault.toLowerCase() as Hex }).close(); // same address, other casing
});

test("a WireGuard key or tunnel address is live on at most one session", () => {
  const p = freshPaths();
  const store = Store.open(p.db, ctx);
  for (const id of [1n, 2n, 3n]) store.saveChannel(channel(id));
  store.createSession(session(1n, KEY_A, "10.8.0.2"), freshMeter());

  assert.throws(() => store.createSession(session(2n, KEY_A, "10.8.0.3"), freshMeter()), /UNIQUE/);
  assert.throws(() => store.createSession(session(2n, KEY_B, "10.8.0.2"), freshMeter()), /UNIQUE/);
  assert.equal(store.getSession(2n), undefined, "the failed insert left nothing behind");
  assert.equal(store.liveSessionByKey(KEY_A)?.channelId, 1n);
  assert.deepEqual(store.usedTunnelIps(), new Set(["10.8.0.2"]));

  // Once channel 1 is closed, its key and address are free for a new channel.
  store.finishChannel(1n, "closed");
  assert.equal(store.getSession(1n)?.state, "ended");
  assert.equal(store.liveSessionByKey(KEY_A), undefined);
  store.createSession(session(3n, KEY_A, "10.8.0.2"), freshMeter());
  assert.equal(store.liveSessionByIp("10.8.0.2")?.channelId, 3n);
  store.close();
});

test("replaying a ChannelOpened event does not overwrite the channel", () => {
  const p = freshPaths();
  const store = Store.open(p.db, ctx);
  store.saveChannel(channel(5n));
  store.finishChannel(5n, "closed");
  store.saveChannel(channel(5n)); // the event poller re-reads an old block range
  assert.equal(store.getChannel(5n)?.status, "closed");
  assert.deepEqual(store.openChannels(), []);
  store.close();
});

test("close records are upserted per channel", () => {
  const p = freshPaths();
  const store = Store.open(p.db, ctx);
  store.saveChannel(channel(1n));
  const base = { channelId: 1n, amount: 500_000n, nonce: 4, gasPrice: 1_000_000_000n, status: "pending" as const, updatedAtMs: 1 };
  store.saveClose({ ...base, txHash: `0x${"01".repeat(32)}` });
  store.saveClose({ ...base, txHash: `0x${"02".repeat(32)}`, gasPrice: 1_200_000_000n, updatedAtMs: 2 }); // replacement
  assert.equal(store.closesIn("pending").length, 1);
  assert.equal(store.getClose(1n)?.txHash, `0x${"02".repeat(32)}`);
  store.saveClose({ ...base, txHash: `0x${"02".repeat(32)}`, status: "mined", updatedAtMs: 3 });
  assert.deepEqual(store.closesIn("pending"), []);
  store.close();
});

test("backups are returned as written, unverified", () => {
  const p = freshPaths();
  const store = Store.open(p.db, ctx, p.backups);
  writeFileSync(join(p.backups, "99.json"), JSON.stringify({ channelId: "99", cumulativeAmount: "1", signature: "0x", chainId: 1, vault: "x" }));
  writeFileSync(join(p.backups, "notes.txt"), "ignored");
  assert.equal(store.readReceiptBackups().length, 1);
  store.close();
});
