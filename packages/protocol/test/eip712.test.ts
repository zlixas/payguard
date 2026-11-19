import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, concat, hexToBigInt, numberToHex, recoverTypedDataAddress, slice } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { aevumTestnetDeployment } from "../src/deployment.ts";
import {
  SignatureError,
  hashReceipt,
  isReceiptSignedBy,
  isSessionSignedBy,
  receiptTypedData,
  recoverReceiptSigner,
  recoverSessionSigner,
  signReceipt,
  signSession,
} from "../src/eip712.ts";

const live = { chainId: aevumTestnetDeployment.chainId, vault: aevumTestnetDeployment.vault };

// Testnet smoke test, channel #1 (README: Smoke test on the live vault).
// signer: ChannelOpened log of tx 0x788b3947…117fd06e. signature: calldata of close tx 0x78557a42…dc02a328,
// which the deployed vault accepted. digest: `cast call <vault> "hashReceipt(uint256,uint256)" 1 500000`.
const smoke = {
  receipt: { channelId: 1n, cumulativeAmount: 500_000n },
  signer: "0x587C9469cf517f1e2236f538115A675d8E5E10d7",
  signature:
    "0x63292744b6779f8ce4f7f97bc9b11b72f5cf88d9777e1eb6dff806fa1dc8c0787f23a6e821dddaee17ae44ad9438c3cd1813a190e49f625ca7d6adf40dcc7c751b",
  digest: "0x5e939ff092f3a3a25463f8ff0ff1cede59c52ec910f2fe3cce0bc0548a5d97cf",
} as const;

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

test("hashReceipt matches the deployed vault's hashReceipt()", () => {
  assert.equal(hashReceipt(live, smoke.receipt), smoke.digest);
});

test("the receipt the vault accepted on testnet recovers to the channel's signer", async () => {
  assert.equal(await recoverReceiptSigner(live, smoke.receipt, smoke.signature), smoke.signer);
  assert.equal(await isReceiptSignedBy(live, smoke.receipt, smoke.signature, smoke.signer), true);
});

test("a receipt is bound to its channel, amount, vault and chain", async () => {
  const other = [
    { ctx: live, receipt: { channelId: 2n, cumulativeAmount: 500_000n } },
    { ctx: live, receipt: { channelId: 1n, cumulativeAmount: 500_001n } },
    { ctx: { ...live, vault: "0x0000000000000000000000000000000000000001" as const }, receipt: smoke.receipt },
    { ctx: { ...live, chainId: 440050 }, receipt: smoke.receipt },
  ];
  for (const { ctx, receipt } of other) {
    assert.equal(await isReceiptSignedBy(ctx, receipt, smoke.signature, smoke.signer), false);
  }
});

test("a high-s copy of a valid signature is rejected, although viem alone would accept it", async () => {
  // (r, s, v) and (r, n - s, v ^ 1) recover the same key. ECDSA.recover in close() rejects the second.
  const s = hexToBigInt(slice(smoke.signature, 32, 64));
  const v = Number(hexToBigInt(slice(smoke.signature, 64, 65)));
  const malleated = concat([slice(smoke.signature, 0, 32), numberToHex(N - s, { size: 32 }), numberToHex(v === 27 ? 28 : 27, { size: 1 })]);

  const viemOnly = await recoverTypedDataAddress({ ...receiptTypedData(live, smoke.receipt), signature: malleated });
  assert.equal(viemOnly, smoke.signer);

  await assert.rejects(recoverReceiptSigner(live, smoke.receipt, malleated), SignatureError);
  assert.equal(await isReceiptSignedBy(live, smoke.receipt, malleated, smoke.signer), false);
});

test("signatures with v = 0/1 or a length other than 65 bytes are rejected", async () => {
  const v01 = concat([slice(smoke.signature, 0, 64), numberToHex(Number(hexToBigInt(slice(smoke.signature, 64, 65))) - 27, { size: 1 })]);
  const compact = slice(smoke.signature, 0, 64);
  const padded: Hex = `${smoke.signature}00`;
  for (const signature of [v01, compact, padded]) {
    await assert.rejects(recoverReceiptSigner(live, smoke.receipt, signature), SignatureError);
  }
});

test("signReceipt produces contract-valid signatures", async () => {
  const signer = privateKeyToAccount(generatePrivateKey());
  for (let i = 0n; i < 20n; i++) {
    const receipt = { channelId: 7n, cumulativeAmount: i * 1000n };
    const signature = await signReceipt(signer, live, receipt);
    assert.equal(await recoverReceiptSigner(live, receipt, signature), signer.address);
  }
});

test("a session signature binds channel, WireGuard key and time", async () => {
  const signer = privateKeyToAccount(generatePrivateKey());
  const session = { channelId: 7n, wgPublicKey: `0x${"ab".repeat(32)}` as Hex, issuedAt: 1_795_000_000n };
  const signature = await signSession(signer, live, session);

  assert.equal(await recoverSessionSigner(live, session, signature), signer.address);
  assert.equal(await isSessionSignedBy(live, { ...session, channelId: 8n }, signature, signer.address), false);
  assert.equal(await isSessionSignedBy(live, { ...session, wgPublicKey: `0x${"cd".repeat(32)}` }, signature, signer.address), false);
  assert.equal(await isSessionSignedBy(live, { ...session, issuedAt: session.issuedAt + 1n }, signature, signer.address), false);
});

test("a session signature is never a valid receipt signature", async () => {
  // Same numbers in both messages; only the domain name and type differ.
  const signer = privateKeyToAccount(generatePrivateKey());
  const signature = await signSession(signer, live, { channelId: 7n, wgPublicKey: numberToHex(500_000n, { size: 32 }), issuedAt: 0n });
  assert.equal(await isReceiptSignedBy(live, { channelId: 7n, cumulativeAmount: 500_000n }, signature, signer.address), false);
});
