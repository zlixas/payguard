import { type Address, type Hex, parseSignature } from "viem";

/** EIP-2612: lets open() pull the deposit with a signature instead of a separate approve transaction. */
export const permitTypes = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export type PermitToken = { address: Address; chainId: number; name: string; version: string };
export type Permit = { owner: Address; spender: Address; value: bigint; nonce: bigint; deadline: bigint };

export function permitTypedData(token: PermitToken, permit: Permit) {
  return {
    domain: { name: token.name, version: token.version, chainId: token.chainId, verifyingContract: token.address },
    types: permitTypes,
    primaryType: "Permit" as const,
    message: permit,
  };
}

/** Splits a 65-byte signature into the (v, r, s) arguments open() takes. */
export function permitVrs(signature: Hex): { v: number; r: Hex; s: Hex } {
  const { r, s, v, yParity } = parseSignature(signature);
  return { v: v !== undefined ? Number(v) : yParity + 27, r, s };
}
