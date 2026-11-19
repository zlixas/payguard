# PayGuard

Pay-per-MB WireGuard VPN. Payment runs over a unidirectional tUSD8 payment channel
on QDay Aevum Testnet (chainId 44005). Built for Aevum Builder Challenge #1.

## How it works

1. **open**: the user locks a tUSD8 deposit in `ChannelVault` for a VPN provider (gasless approval via EIP-2612 permit).
2. **off-chain**: while traffic flows, the user signs EIP-712 *receipts* with the cumulative amount owed
   (e.g. "channel 7, 1.25 tUSD8 total"). No transaction per MB.
3. **close**: the provider submits the latest receipt once. It gets that amount and the rest returns to the user.
4. **refund**: if the provider never closes, the user withdraws the full deposit after `expiry`.

## Deployment (QDay Aevum Testnet, chainId 44005)

| | |
|---|---|
| ChannelVault | [`0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6`](https://explorer-test.qday.info/address/0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6) |
| Token (tUSD8) | `0x456569838f1d43009A91ebA4263147Afd7233483` |
| Deploy tx | [`0xb38474e2…39ebab3f`](https://explorer-test.qday.info/tx/0xb38474e230759a037354dd534ed640c44682d80901a68c0f4840b59b39ebab3f) (block 3568366) |
| Source | `contracts/src/ChannelVault.sol` as of commit `4cb2fc6` (unchanged since) |
| Compiler | solc 0.8.28, optimizer 200 runs, `evm_version = "shanghai"` |

Explorer source verification is not available on Aevum yet. Instead, a fork test rebuilds the vault
from this source and checks it against the chain:
- it forks the chain one block before the deployment,
- deploys from the same deployer at the same nonce,
- requires the same address and byte-for-byte the same runtime code.

To reproduce:

```bash
cd contracts
AEVUM_RPC_URL=https://rpc-test.qday.info \
VAULT_ADDRESS=0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6 \
VAULT_DEPLOY_BLOCK=3568366 \
PROVIDER_ADDRESS=0x1CDf3FEF634C1c1607d8B7Fd7C373DA8Ef1EC236 \
forge test --match-path 'test/fork/*'
```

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
