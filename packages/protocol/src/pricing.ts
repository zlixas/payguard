/** 1 MB is 10^6 bytes (SI), not 2^20. */
export const BYTES_PER_MB = 1_000_000n;

/** What the meter counts. The daemon publishes this text in /v1/info, and the client shows it. */
export const BILLING_DESCRIPTION =
  "WireGuard encrypted transfer as reported by `wg show transfer`, rx+tx. " +
  "Includes WireGuard overhead (data headers, auth tags, padding, handshakes, keepalives). " +
  "Excludes outer IP/UDP headers.";

/** tUSD8 base units owed for `bytes`, rounded up: the provider is never paid for less than it carried. */
export function costOfBytes(bytes: bigint, pricePerMB: bigint): bigint {
  assertPricing(bytes, pricePerMB);
  return (bytes * pricePerMB + BYTES_PER_MB - 1n) / BYTES_PER_MB;
}

/** Bytes that a cumulative amount pays for, rounded down. */
export function bytesPaidFor(amount: bigint, pricePerMB: bigint): bigint {
  assertPricing(amount, pricePerMB);
  return (amount * BYTES_PER_MB) / pricePerMB;
}

function assertPricing(value: bigint, pricePerMB: bigint): void {
  if (pricePerMB <= 0n) throw new RangeError("pricePerMB must be positive");
  if (value < 0n) throw new RangeError("value must not be negative");
}
