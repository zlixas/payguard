import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, concat, hexToBigInt, numberToHex, slice } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signReceipt } from "@payguard/protocol";
import { type ChannelTerms, checkReceipt } from "../src/receipts.ts";

const ctx = { chainId: 44005, vault: "0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6" } as const;
const signer = privateKeyToAccount(generatePrivateKey());
const channel: ChannelTerms = { id: 7n, signer: signer.address, deposit: 1_000_000n };

async function receipt(amount: bigint, channelId = channel.id, by = signer) {
  return { channelId, cumulativeAmount: amount, signature: await signReceipt(by, ctx, { channelId, cumulativeAmount: amount }) };
}

test("a higher receipt signed by the channel's signer is accepted", async () => {
  assert.deepEqual(await checkReceipt(ctx, channel, 0n, await receipt(1000n)), { kind: "accept" });
  assert.deepEqual(await checkReceipt(ctx, channel, 1000n, await receipt(2000n)), { kind: "accept" });
  assert.deepEqual(await checkReceipt(ctx, channel, 0n, await receipt(channel.deposit)), { kind: "accept" });
});

test("resending the held receipt is a duplicate, not an error", async () => {
  assert.deepEqual(await checkReceipt(ctx, channel, 1000n, await receipt(1000n)), { kind: "duplicate" });
});

test("rejections carry the API error code", async () => {
  const stranger = privateKeyToAccount(generatePrivateKey());
  const cases: Array<[string, Promise<{ channelId: bigint; cumulativeAmount: bigint; signature: Hex }>, bigint, string]> = [
    ["lower than held", receipt(999n), 1000n, "receipt_not_monotonic"],
    ["above deposit", receipt(channel.deposit + 1n), 0n, "receipt_exceeds_deposit"],
    ["for another channel", receipt(1000n, 8n), 0n, "wrong_channel"],
    ["signed by someone else", receipt(1000n, channel.id, stranger), 0n, "bad_signature"],
  ];
  for (const [name, r, current, error] of cases) {
    const result = await checkReceipt(ctx, channel, current, await r);
    assert.equal(result.kind, "reject", name);
    assert.equal(result.kind === "reject" && result.error, error, name);
  }
});

test("a tampered amount fails the signature check", async () => {
  const r = await receipt(1000n);
  const result = await checkReceipt(ctx, channel, 0n, { ...r, cumulativeAmount: 900_000n });
  assert.equal(result.kind === "reject" && result.error, "bad_signature");
});

test("a high-s copy of a valid receipt is rejected (close() would reject it)", async () => {
  const r = await receipt(1000n);
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const s = hexToBigInt(slice(r.signature, 32, 64));
  const v = Number(hexToBigInt(slice(r.signature, 64, 65)));
  const malleated = concat([slice(r.signature, 0, 32), numberToHex(N - s, { size: 32 }), numberToHex(v === 27 ? 28 : 27, { size: 1 })]);
  const result = await checkReceipt(ctx, channel, 0n, { ...r, signature: malleated });
  assert.equal(result.kind === "reject" && result.error, "bad_signature");
});

test("a lower receipt with a bad signature reports bad_signature, not monotonicity", async () => {
  // Signature first: unverified input never tells the sender anything about the held amount.
  const stranger = privateKeyToAccount(generatePrivateKey());
  const result = await checkReceipt(ctx, channel, 5000n, await receipt(1000n, channel.id, stranger));
  assert.equal(result.kind === "reject" && result.error, "bad_signature");
});
