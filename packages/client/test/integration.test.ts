// Client against the real daemon code on a local anvil chain: permit-only open, pinned info and
// handshake, receipts, goodbye, and the immediate close that returns the unused deposit.
import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Abi, type Address, type Hex, createPublicClient, createWalletClient, defineChain, erc20Abi, http, keccak256, toHex } from "viem";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { type Deployment, bytes32ToWgKey, signReceipt, signSession, wgKeyToBytes32 } from "@payguard/protocol";
import { Chain } from "../../daemon/src/chain.ts";
import { publicServer } from "../../daemon/src/http.ts";
import { silentLogger } from "../../daemon/src/log.ts";
import { Service } from "../../daemon/src/service.ts";
import { Store } from "../../daemon/src/store.ts";
import { FakeWireGuard, foundryBin, startAnvil } from "../../daemon/test/helpers.ts";
import { checkInfo, checkSession, getInfo, openSession } from "../src/node-api.ts";
import { type PinnedNode } from "../src/nodes.ts";
import { UserVault } from "../src/onchain.ts";
import { generateWgKeyPair } from "../src/wireguard.ts";

const anvilBin = foundryBin("anvil");
const out = new URL("../../../contracts/out/", import.meta.url);
const artifact = (name: string) => JSON.parse(readFileSync(new URL(`${name}.sol/${name}.json`, out), "utf8")) as { abi: Abi; bytecode: { object: Hex } };
const skip = !anvilBin ? "anvil not installed" : !existsSync(new URL("ChannelVault.sol/ChannelVault.json", out)) ? "run forge build first" : false;

const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic, local only
const deployer = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
const node = mnemonicToAccount(MNEMONIC, { addressIndex: 1 });
const user = mnemonicToAccount(MNEMONIC, { addressIndex: 2 });
const cold = mnemonicToAccount(MNEMONIC, { addressIndex: 3 }).address;

let anvil: { rpcUrl: string; proc: ChildProcess } | undefined;
const dir = mkdtempSync(join(tmpdir(), "payguard-client-e2e-"));
after(() => {
  anvil?.proc.kill();
  rmSync(dir, { recursive: true, force: true });
});

test("connect flow: permit-only open, pinned handshake, pay, goodbye, immediate close", { skip }, async () => {
  anvil = await startAnvil(anvilBin!);
  const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [anvil.rpcUrl] } } });
  const pub = createPublicClient({ chain, transport: http() });
  const deployerWallet = createWalletClient({ account: deployer, chain, transport: http() });
  const mock = artifact("MockTUSD8");
  const cv = artifact("ChannelVault");
  const token = (await pub.waitForTransactionReceipt({ hash: await deployerWallet.deployContract({ abi: mock.abi, bytecode: mock.bytecode.object }) })).contractAddress!;
  const vaultAddr = (await pub.waitForTransactionReceipt({ hash: await deployerWallet.deployContract({ abi: cv.abi, bytecode: cv.bytecode.object, args: [token] }) })).contractAddress!;
  await pub.waitForTransactionReceipt({ hash: await deployerWallet.writeContract({ address: token, abi: mock.abi, functionName: "mint", args: [user.address, 10_000_000n] }) });

  // MockTUSD8 is ERC20Permit("tUSD8"): version "1". The real tUSD8 is version "2".
  const d: Deployment = { chainId: 31337, vault: vaultAddr, token, deployBlock: 0n, permit: { name: "tUSD8", version: "1" } };
  const ctx = { chainId: d.chainId, vault: d.vault };

  // The node: real daemon Service and public HTTP server, fake wg0.
  const wg = new FakeWireGuard(bytes32ToWgKey(keccak256(toHex("node server key"))));
  const store = Store.open(join(dir, "daemon.db"), ctx, join(dir, "receipts"));
  const service = new Service({
    config: {
      token, deployBlock: 0n, confirmations: 0, logChunkBlocks: 1000, pricePerMB: 1000n, creditBytes: 1_000_000n, meterIntervalSec: 2, peerRateBytesPerSec: 6_250_000n,
      timing: { closeMarginSec: 900, minSessionSec: 900, clockToleranceSec: 60 }, alarmBeforeExpirySec: 300, replaceAfterSec: 60,
      maxPeers: 10, wgEndpoint: "127.0.0.1:51820", receiptUrl: "http://10.8.0.1:7001/v1/receipt", sweepTo: cold, sweepThreshold: 10n ** 12n, lowGasWarnWei: 0n,
    },
    ctx, store, wg, chain: new Chain({ rpcUrl: anvil.rpcUrl, chainId: 31337, vault: vaultAddr, token, account: node }), log: silentLogger,
  });
  await service.start();
  const server = publicServer(service, { sessionRatePerMin: 600, receiptRatePerSec: 50 }, silentLogger).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pin: PinnedNode = { url: base, provider: node.address, wgPublicKey: wg.serverKey, endpoint: "127.0.0.1:51820" };

  try {
    // Pinned info
    const info = await getInfo(base);
    assert.deepEqual(checkInfo(info, pin, d, 1000n), []);
    assert.equal(checkInfo(info, { ...pin, provider: cold as Address }, d, 1000n).length, 1, "a different provider is refused");
    assert.equal(checkInfo(info, pin, d, 999n).length, 1, "a price above the maximum is refused");
    assert.equal(checkInfo(info, pin, { ...d, vault: token }, 1000n).length, 1, "another vault is refused");

    // Open with a permit only: the user never sent approve().
    const client = new UserVault(d, chain, user);
    const session = privateKeyToAccount(generatePrivateKey());
    const expiry = (await client.blockTime()) + 3600;
    const { channelId } = await client.open({ provider: info.provider, signer: session.address, amount: 200_000n, expiry });
    assert.equal(await pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [user.address, vaultAddr] }), 0n);
    assert.deepEqual(await client.readChannel(channelId), { user: user.address, expiry, provider: node.address, signer: session.address, deposit: 200_000n });

    // Handshake: the answer carries the pinned key; a different pin would be refused.
    const wgKeys = generateWgKeyPair();
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = await signSession(session, ctx, { channelId, wgPublicKey: wgKeyToBytes32(wgKeys.publicKey), issuedAt: BigInt(issuedAt) });
    const s = await openSession(base, { channelId, wgPublicKey: wgKeys.publicKey, issuedAt, signature });
    assert.deepEqual(checkSession(s, pin, 1000n), []);
    assert.equal(checkSession(s, { ...pin, wgPublicKey: generateWgKeyPair().publicKey }, 1000n).length, 1, "MITM key is refused");
    assert.ok(wg.table.has(wgKeys.publicKey));

    // Pay ahead (as the client loop would), then leave.
    const r = await service.receipt(s.clientAddress, { channelId, cumulativeAmount: 1500n, signature: await signReceipt(session, ctx, { channelId, cumulativeAmount: 1500n }) });
    assert.equal(r.acceptedAmount, "1500");
    assert.deepEqual(await service.goodbye(s.clientAddress), { closing: true });
    assert.ok(wg.table.has(wgKeys.publicKey), "the peer stays until the answer is out");

    // The node closes on its next settlement pass, not 15 minutes before expiry.
    await service.settle();
    assert.equal(wg.table.has(wgKeys.publicKey), false, "the settlement pass removed the peer");
    const settled = await client.waitSettled(channelId, 30_000, 200);
    assert.equal(settled?.kind, "closed");
    assert.equal(settled?.kind === "closed" && settled.paidToProvider, 1500n);
    assert.equal(settled?.kind === "closed" && settled.refundedToUser, 198_500n);
    assert.equal((await client.balances()).token, 10_000_000n - 1500n);
  } finally {
    server.close();
    store.close();
  }
});
