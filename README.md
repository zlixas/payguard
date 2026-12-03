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

### Smoke test on the live vault

[`contracts/script/SmokeTest.s.sol`](contracts/script/SmokeTest.s.sol) ran the full flow once on testnet:
a 1 tUSD8 channel, a 0.5 tUSD8 receipt signed by an in-memory session key, then `close()`.
All four transactions succeeded and the record is in `contracts/broadcast/SmokeTest.s.sol/44005/`.

| Step | Tx | Block |
|---|---|---|
| Provider funds the user with 1 tUSD8 | [`0x26a38b79…b8267b80`](https://explorer-test.qday.info/tx/0x26a38b79953321ae179e6b77d56169b6b571a7764f5e58ea35351828b8267b80) | 3571437 |
| Provider funds the user with 0.01 tQDAY for gas | [`0x907c8a16…0e547c94`](https://explorer-test.qday.info/tx/0x907c8a160d84ad80c157238bfc8d6ff99e3a0f30a9f3c37fb649db7d0e547c94) | 3571440 |
| User `open()`s channel #1 with a permit (no separate approve) | [`0x788b3947…117fd06e`](https://explorer-test.qday.info/tx/0x788b394718e45462e4db90ad61daf30aa4c37dba70bc330062ab9023117fd06e) | 3571443 |
| Provider `close()`s with the 0.5 tUSD8 receipt | [`0x78557a42…dc02a328`](https://explorer-test.qday.info/tx/0x78557a429e07418d57f42c7c3f5d4c664441b86984c8611b17156422dc02a328) | 3571446 |

The close emitted `ChannelClosed(1, paidToProvider = 0.5, refundedToUser = 0.5)`.
Afterwards the vault held 0 tUSD8 and `channels(1)` was empty.

## Public node

One PayGuard node runs on testnet. The client pins it: it refuses a node whose provider address or
WireGuard key differs from these values (`packages/client/src/nodes.ts`; a test keeps the two in sync).

| | |
|---|---|
| API | `https://188-240-81-16.sslip.io` |
| WireGuard endpoint | `188.240.81.16:51820` |
| WireGuard public key | `b7uGf7n6BXnDl1A8we6/Q7xPjl7hpnr82owCVTD+aCk=` |
| Provider (node wallet) | `0x7343B9755cCa156AE47081ef701122cd07acaC7B` |
| Price | 0.001 tUSD8 per MB (10⁶ bytes, both directions, WireGuard overhead included) |

```bash
pnpm install
pnpm payguard setup                    # once: the pinned wireproxy (sha256-checked) to ~/.payguard/bin
pnpm payguard connect --node https://188-240-81-16.sslip.io --budget 0.2
```

By default the client is an **app-level proxy**. It changes no routes, DNS or system settings and needs
no sudo, so it coexists with other VPNs and local proxies:
- SOCKS5 on `127.0.0.1:1080` and HTTP on `127.0.0.1:1081` (change with `--socks-port` / `--http-port`),
  both behind a random per-session login;
- only apps pointed at the proxy go through the node, and only their traffic is billed.

`--full-tunnel` sends the whole Mac through the node with wg-quick instead
(`brew install wireguard-tools`, needs sudo).

## Docker demo

```bash
demo/up.sh offline       # one node, 7 honest research agents, 3 attackers, live panel on 127.0.0.1:8080
```

Seven honest research agents pay per MB until their budget runs out. Three attackers fail:
- forged receipts are refused;
- an agent that stops paying is cut off;
- a second WireGuard key on the same channel is refused.

The demo runs at a **demo price of 0.01 tUSD8/MB**; the real price is set by each provider.
See [docs/DEMO.md](docs/DEMO.md).

## Layout

```
contracts/           Foundry project (ChannelVault)
packages/protocol/   shared wire protocol: EIP-712 receipts and sessions, pricing, API schemas
packages/daemon/     provider daemon (WireGuard + metering + settlement)
packages/client/     reference client for macOS (`payguard connect`)
deploy/              one-shot Debian 12 installer and its templates
demo/                Docker Compose demo (packages/demo holds its code)
```

## Development

```bash
cp .env.example .env        # addresses only; keys live in Foundry keystores
cd contracts
forge build
forge test                  # unit + fuzz + invariant (fork tests skip without an RPC)
AEVUM_RPC_URL=https://rpc-test.qday.info forge test --match-path 'test/fork/*'   # against real tUSD8, nothing broadcast

cd ..
pnpm install                # pnpm 10.34.9; versions published < 14 days ago are refused
pnpm typecheck
pnpm test                   # protocol + daemon; the daemon's end-to-end test runs on anvil (needs forge build)
```

Design decisions and the rules behind them are in [docs/DESIGN.md](docs/DESIGN.md).
The provider daemon design is in [docs/DAEMON.md](docs/DAEMON.md); deployment is in [docs/DEPLOY.md](docs/DEPLOY.md).

Aevum runs the **Shanghai** EVM, so `evm_version = "shanghai"` in `foundry.toml` is required.
