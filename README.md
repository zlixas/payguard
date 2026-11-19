# PayGuard

Pay-per-MB WireGuard VPN. Payment runs over a unidirectional tUSD8 payment channel
on QDay Aevum Testnet (chainId 44005). Built for Aevum Builder Challenge #1.

## How it works

1. **open**: the user locks a tUSD8 deposit in `ChannelVault` for a VPN provider (gasless approval via EIP-2612 permit).
2. **off-chain**: while traffic flows, the user signs EIP-712 *receipts* with the cumulative amount owed
   (e.g. "channel 7, 1.25 tUSD8 total"). No transaction per MB.
3. **close**: the provider submits the latest receipt once. It gets that amount and the rest returns to the user.
4. **refund**: if the provider never closes, the user withdraws the full deposit after `expiry`.

## Layout

```
contracts/   Foundry project (ChannelVault)
packages/    TypeScript (viem) client/provider (coming soon)
```

## Development

```bash
cp .env.example .env        # testnet throwaway keys only
cd contracts
forge build
forge test                  # unit + fuzz + invariant (fork tests skip without an RPC)
AEVUM_RPC_URL=https://rpc-test.qday.info forge test --match-path 'test/fork/*'   # against real tUSD8, nothing broadcast
```

Design decisions and the rules behind them are in [docs/DESIGN.md](docs/DESIGN.md).

Aevum runs the **Shanghai** EVM, so `evm_version = "shanghai"` in `foundry.toml` is required.
