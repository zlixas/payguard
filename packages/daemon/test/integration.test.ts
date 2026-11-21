// End to end on a local anvil chain: the real ChannelVault and MockTUSD8 bytecode from contracts/out,
// the real Chain (viem), Store (SQLite) and public HTTP server, and a fake wg0.
import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  type Abi,
  type Address,
  type Hex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  http,
  keccak256,
  toHex,
  zeroHash,
} from "viem";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import {
  BYTES_PER_MB,
  bytes32ToWgKey,
  costOfBytes,
  errorResponse,
  infoResponse,
  sessionRequest,
  sessionResponse,
  signReceipt,
  signSession,
  wgKeyToBytes32,
} from "@payguard/protocol";
import { Chain } from "../src/chain.ts";
import { publicServer } from "../src/http.ts";
import { silentLogger } from "../src/log.ts";
import { Service, ServiceError } from "../src/service.ts";
import { Store } from "../src/store.ts";
import { FakeWireGuard, foundryBin, startAnvil } from "./helpers.ts";

const anvilBin = foundryBin("anvil");
const out = new URL("../../../contracts/out/", import.meta.url);
const artifact = (name: string) => JSON.parse(readFileSync(new URL(`${name}.sol/${name}.json`, out), "utf8")) as { abi: Abi; bytecode: { object: Hex } };
const skip = !anvilBin ? "anvil not installed" : !existsSync(new URL("ChannelVault.sol/ChannelVault.json", out)) ? "run forge build first" : false;

const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic, local only
const deployer = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
const node = mnemonicToAccount(MNEMONIC, { addressIndex: 1 });
const user = mnemonicToAccount(MNEMONIC, { addressIndex: 2 });
const cold = mnemonicToAccount(MNEMONIC, { addressIndex: 3 }).address;
const sessionKey = privateKeyToAccount(generatePrivateKey());

const MB = BYTES_PER_MB;
const DEPOSIT = 1_000_000n; // 1 tUSD8
const PRICE = 1000n;
const KEY_A = bytes32ToWgKey(keccak256(toHex("client A")));
const KEY_B = bytes32ToWgKey(keccak256(toHex("client B")));

let anvil: { rpcUrl: string; proc: ChildProcess };
let vault: Address;
let token: Address;
let channelId: bigint;
let expiry: number;
const dir = mkdtempSync(join(tmpdir(), "payguard-e2e-"));
let nowMs = Date.now();

before(async () => {
  if (skip) return;
  anvil = await startAnvil(anvilBin!);
  const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [anvil.rpcUrl] } } });
  const pub = createPublicClient({ chain, transport: http() });
  const wallet = (account: typeof deployer) => createWalletClient({ account, chain, transport: http() });

  const mock = artifact("MockTUSD8");
  const cv = artifact("ChannelVault");
  token = (await pub.waitForTransactionReceipt({ hash: await wallet(deployer).deployContract({ abi: mock.abi, bytecode: mock.bytecode.object }) })).contractAddress!;
  vault = (await pub.waitForTransactionReceipt({ hash: await wallet(deployer).deployContract({ abi: cv.abi, bytecode: cv.bytecode.object, args: [token] }) })).contractAddress!;

  const send = async (account: typeof deployer, address: Address, abi: Abi, functionName: string, args: unknown[]) =>
    pub.waitForTransactionReceipt({ hash: await wallet(account).writeContract({ address, abi, functionName, args }) });
  await send(deployer, token, mock.abi, "mint", [user.address, 10n * DEPOSIT]);
  await send(user, token, mock.abi, "approve", [vault, DEPOSIT]);
  // An empty permit fails inside open()'s try/catch; the approval above pays instead.
  expiry = Number((await pub.getBlock()).timestamp) + 2 * 3600;
  await send(user, vault, cv.abi, "open", [node.address, sessionKey.address, DEPOSIT, BigInt(expiry), 0n, 0, zeroHash, zeroHash]);
  channelId = 1n;
});

after(() => {
  anvil?.proc.kill();
  rmSync(dir, { recursive: true, force: true });
});

function makeService(wg: FakeWireGuard) {
  const ctx = { chainId: 31337, vault };
  const store = Store.open(join(dir, "daemon.db"), ctx, join(dir, "receipts"));
  const service = new Service({
    config: {
      token,
      deployBlock: 0n,
      confirmations: 0,
      logChunkBlocks: 1000,
      pricePerMB: PRICE,
      creditBytes: MB,
      meterIntervalSec: 2,
      peerRateBytesPerSec: 6_250_000n,
      timing: { closeMarginSec: 900, minSessionSec: 900, clockToleranceSec: 60 },
      alarmBeforeExpirySec: 300,
      replaceAfterSec: 60,
      maxPeers: 10,
      wgEndpoint: "127.0.0.1:51820",
      receiptUrl: "http://10.8.0.1:7001/v1/receipt",
      sweepTo: cold,
      sweepThreshold: 1n,
      lowGasWarnWei: 0n,
    },
    ctx,
    store,
    wg,
    chain: new Chain({ rpcUrl: anvil.rpcUrl, chainId: 31337, vault, token, account: node }),
    log: silentLogger,
    clock: () => nowMs,
  });
  return { service, store };
}

async function sessionBody(wgKey: string, signer = sessionKey, latest?: bigint) {
  const issuedAt = Math.floor(nowMs / 1000);
  const signature = await signSession(signer, { chainId: 31337, vault }, { channelId, wgPublicKey: wgKeyToBytes32(wgKey), issuedAt: BigInt(issuedAt) });
  const body: Record<string, unknown> = { channelId: channelId.toString(), wgPublicKey: wgKey, issuedAt, signature };
  if (latest !== undefined) body.latestReceipt = await receiptBody(latest);
  return body;
}

async function receiptBody(amount: bigint) {
  const signature = await signReceipt(sessionKey, { chainId: 31337, vault }, { channelId, cumulativeAmount: amount });
  return { channelId: channelId.toString(), cumulativeAmount: amount.toString(), signature };
}

async function post(base: string, path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as unknown };
}

async function rpc(method: string, params: unknown[] = []) {
  await fetch(anvil.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}

test("a channel's life through the daemon: admit, meter, cut off, pay, restart, close, sweep", { skip }, async () => {
  const wg = new FakeWireGuard(bytes32ToWgKey(keccak256(toHex("server"))));
  let { service, store } = makeService(wg);
  await service.start();
  assert.equal(store.getChannel(channelId)?.status, "open", "ChannelOpened was picked up");

  const server = publicServer(service, { sessionRatePerMin: 600, receiptRatePerSec: 50 }, silentLogger).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // /v1/info
    const info = infoResponse.parse(await (await fetch(`${base}/v1/info`)).json());
    assert.equal(info.provider, node.address);
    assert.equal(info.pricePerMB, PRICE);

    // Admission and binding
    let r = await post(base, "/v1/session", await sessionBody(KEY_A));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const s = sessionResponse.parse(r.json);
    assert.equal(s.clientAddress, "10.8.0.2");
    assert.ok(wg.table.has(KEY_A));

    r = await post(base, "/v1/session", await sessionBody(KEY_B));
    assert.deepEqual([r.status, errorResponse.parse(r.json).error], [409, "channel_bound_to_other_key"]);
    r = await post(base, "/v1/session", await sessionBody(KEY_A, privateKeyToAccount(generatePrivateKey())));
    assert.deepEqual([r.status, errorResponse.parse(r.json).error], [401, "bad_signature"]);
    r = await post(base, "/v1/session", { ...(await sessionBody(KEY_A)), issuedAt: Math.floor(nowMs / 1000) - 3600 });
    assert.equal(errorResponse.parse(r.json).error, "stale_session");

    // 3 MB unpaid: grace on the first tick, cut off on the next
    wg.use(KEY_A, 3n * MB);
    await service.meterTick();
    assert.ok(wg.table.has(KEY_A), "still in grace");
    nowMs += 2000;
    await service.meterTick();
    assert.equal(wg.table.has(KEY_A), false, "cut off");
    assert.equal(store.getSession(channelId)?.state, "cut_off");

    // Reconnecting needs a receipt that covers the debt
    r = await post(base, "/v1/session", await sessionBody(KEY_A));
    assert.deepEqual([r.status, errorResponse.parse(r.json).error], [402, "debt_unpaid"]);
    r = await post(base, "/v1/session", await sessionBody(KEY_A, sessionKey, costOfBytes(3n * MB, PRICE)));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(wg.table.has(KEY_A));
    assert.equal(store.getSession(channelId)?.state, "active");

    // Receipts arrive from the tunnel address
    const ok = await service.receipt("10.8.0.2", { channelId, cumulativeAmount: 5000n, signature: (await receiptBody(5000n)).signature });
    assert.deepEqual(ok, { acceptedAmount: "5000", billedBytes: (3n * MB).toString(), owedAmount: "3000", creditLeftBytes: (3n * MB).toString() });
    await assert.rejects(service.receipt("10.8.0.2", { channelId, cumulativeAmount: 4000n, signature: (await receiptBody(4000n)).signature }), (e: unknown) => e instanceof ServiceError && e.code === "receipt_not_monotonic");
    await assert.rejects(service.receipt("10.8.0.9", { channelId, cumulativeAmount: 6000n, signature: (await receiptBody(6000n)).signature }), (e: unknown) => e instanceof ServiceError && e.code === "wrong_channel");
  } finally {
    server.close();
  }

  // Restart: a new process with the same database and the same (still running) wg0
  store.close();
  ({ service, store } = makeService(wg));
  await service.start();
  assert.equal(store.getReceipt(channelId)?.amount, 5000n, "the latest receipt survived the restart");
  assert.ok(wg.table.has(KEY_A), "the peer was kept");

  // Receipt responses bill as of now, not as of the last metering tick.
  wg.use(KEY_A, MB);
  nowMs += 1000;
  const live = await service.receipt("10.8.0.2", { channelId, cumulativeAmount: 5000n, signature: (await receiptBody(5000n)).signature });
  assert.equal(live.billedBytes, (4n * MB).toString(), "the 1 MB used since the last tick is already billed");
  assert.equal(service.info().billing.peerRateBytesPerSec, "6250000");

  // wg0 restarted behind the daemon's back: the peer and its counters are gone. Reconnecting re-adds
  // it with counters at zero; a receipt right after must not bill the old counters a second time.
  nowMs += 1000;
  await service.meterTick(); // also leaves a fresh counter reading in the daemon's cache
  const billedBefore = store.getMeter(channelId)!.billedBytes;
  wg.table.delete(KEY_A);
  await service.session(sessionRequest.parse(await sessionBody(KEY_A)));
  assert.ok(wg.table.has(KEY_A), "the peer is back");
  const after = await service.receipt("10.8.0.2", { channelId, cumulativeAmount: 5000n, signature: (await receiptBody(5000n)).signature });
  assert.equal(after.billedBytes, billedBefore.toString(), "nothing billed twice after the re-add");

  // Nothing to settle yet
  await service.settle();
  assert.equal(store.getClose(channelId), undefined);

  // Ten minutes before expiry (inside the 15-minute margin): stop service and close
  await rpc("evm_setNextBlockTimestamp", [expiry - 600]);
  await rpc("evm_mine");
  await service.syncEvents();
  await service.settle();
  assert.equal(wg.table.has(KEY_A), false, "service stopped before close");
  assert.equal(store.getSession(channelId)?.state, "ended");
  assert.equal(store.getClose(channelId)?.status, "pending");

  await service.settle(); // sees the mined close, and sweeps the 5000 to the cold wallet
  await service.syncEvents();
  assert.equal(store.getChannel(channelId)?.status, "closed");
  assert.equal(store.getClose(channelId)?.status, "mined");
  await service.settle(); // picks up the mined sweep

  const chain = new Chain({ rpcUrl: anvil.rpcUrl, chainId: 31337, vault, token, account: node });
  assert.equal(await chain.tokenBalance(vault), 0n);
  assert.equal(await chain.tokenBalance(user.address), 10n * DEPOSIT - 5000n);
  assert.equal(await chain.tokenBalance(cold), 5000n);
  assert.equal(await chain.tokenBalance(node.address), 0n);
  store.close();
});
