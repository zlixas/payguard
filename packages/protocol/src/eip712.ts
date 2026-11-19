import {
  type Address,
  type Hex,
  hashTypedData,
  hexToBigInt,
  hexToNumber,
  isAddressEqual,
  isHex,
  recoverTypedDataAddress,
  size,
  slice,
} from "viem";
import type { LocalAccount } from "viem/accounts";

/** A signature is only valid for one vault on one chain. Both domains below are bound to it. */
export type VaultContext = { chainId: number; vault: Address };

// ---------------------------------------------------------------- receipts (verified on chain by close())

export type Receipt = { channelId: bigint; cumulativeAmount: bigint };

/** Must match ChannelVault's RECEIPT_TYPEHASH: Receipt(uint256 channelId,uint256 cumulativeAmount). */
export const receiptTypes = {
  Receipt: [
    { name: "channelId", type: "uint256" },
    { name: "cumulativeAmount", type: "uint256" },
  ],
} as const;

/** Must match ChannelVault's constructor: EIP712("PayGuard ChannelVault", "1"). */
export function receiptTypedData(ctx: VaultContext, receipt: Receipt) {
  return {
    domain: { name: "PayGuard ChannelVault", version: "1", chainId: ctx.chainId, verifyingContract: ctx.vault },
    types: receiptTypes,
    primaryType: "Receipt" as const,
    message: receipt,
  };
}

/** Same digest as ChannelVault.hashReceipt(channelId, cumulativeAmount). */
export function hashReceipt(ctx: VaultContext, receipt: Receipt): Hex {
  return hashTypedData(receiptTypedData(ctx, receipt));
}

export function signReceipt(signer: LocalAccount, ctx: VaultContext, receipt: Receipt): Promise<Hex> {
  return signer.signTypedData(receiptTypedData(ctx, receipt));
}

/** Throws SignatureError for any signature close() would reject by shape alone. */
export async function recoverReceiptSigner(ctx: VaultContext, receipt: Receipt, signature: Hex): Promise<Address> {
  assertContractSignature(signature);
  return recoverTypedDataAddress({ ...receiptTypedData(ctx, receipt), signature });
}

// ---------------------------------------------------------------- sessions (verified off chain by the daemon)

/** Proves the channel's session key wants this WireGuard key bound to the channel. */
export type Session = { channelId: bigint; wgPublicKey: Hex; issuedAt: bigint };

export const sessionTypes = {
  Session: [
    { name: "channelId", type: "uint256" },
    { name: "wgPublicKey", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;

// A different domain name from receipts, so neither kind of signature can stand in for the other.
export function sessionTypedData(ctx: VaultContext, session: Session) {
  return {
    domain: { name: "PayGuard Session", version: "1", chainId: ctx.chainId, verifyingContract: ctx.vault },
    types: sessionTypes,
    primaryType: "Session" as const,
    message: session,
  };
}

export function signSession(signer: LocalAccount, ctx: VaultContext, session: Session): Promise<Hex> {
  return signer.signTypedData(sessionTypedData(ctx, session));
}

export async function recoverSessionSigner(ctx: VaultContext, session: Session, signature: Hex): Promise<Address> {
  assertContractSignature(signature);
  return recoverTypedDataAddress({ ...sessionTypedData(ctx, session), signature });
}

// ---------------------------------------------------------------- signature shape

export class SignatureError extends Error {
  override name = "SignatureError";
}

/** secp256k1 group order n, halved. OpenZeppelin's ECDSA.recover rejects any s above it. */
const SECP256K1_N_HALF = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Off-chain checks must be at least as strict as ChannelVault's, or the daemon could accept a
 * receipt that close() later rejects. OpenZeppelin ECDSA.recover only takes 65-byte (r, s, v)
 * signatures with a low s and v of 27 or 28; viem alone would also recover from the others.
 */
export function assertContractSignature(signature: Hex): void {
  if (!isHex(signature, { strict: true }) || size(signature) !== 65) {
    throw new SignatureError("signature must be 65 bytes: r, s, v");
  }
  if (hexToBigInt(slice(signature, 32, 64)) > SECP256K1_N_HALF) {
    throw new SignatureError("signature has a high s value");
  }
  const v = hexToNumber(slice(signature, 64, 65));
  if (v !== 27 && v !== 28) throw new SignatureError("signature v must be 27 or 28");
}

/** True when `signature` is a contract-valid signature of `receipt` by `signer`. Never throws. */
export async function isReceiptSignedBy(
  ctx: VaultContext,
  receipt: Receipt,
  signature: Hex,
  signer: Address,
): Promise<boolean> {
  try {
    return isAddressEqual(await recoverReceiptSigner(ctx, receipt, signature), signer);
  } catch {
    return false;
  }
}

/** True when `signature` is a valid signature of `session` by `signer`. Never throws. */
export async function isSessionSignedBy(
  ctx: VaultContext,
  session: Session,
  signature: Hex,
  signer: Address,
): Promise<boolean> {
  try {
    return isAddressEqual(await recoverSessionSigner(ctx, session, signature), signer);
  } catch {
    return false;
  }
}
