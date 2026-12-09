# PayGuard

**A pay-per-megabyte WireGuard VPN for AI agents, settled in tUSD8 over payment channels on QDay Aevum Testnet.**

![PayGuard panel during the testnet run: 153 off-chain payments, 18 on-chain transactions](docs/img/testnet-panel.png)

🎬 **Demo video:** [youtu.be/nH89oN_nffc](https://youtu.be/nH89oN_nffc) · Aevum Builder Challenge #1 · chainId 44005 · MIT licensed

▶ **Live replay:** [payguard-demo-iota.vercel.app](https://payguard-demo-iota.vercel.app) (a recorded replay of testnet run 2; every transaction links to the explorer)

---

## Problem → solution

**Problem.** An agent that buys bandwidth (or any metered service) should pay for what it uses, as it
uses it. A token transfer per megabyte would cost more gas than the data, take a block per payment,
and flood the chain. Prepaid accounts move the risk to the buyer instead: they trust the provider with
the money and cannot cancel.

**Solution.** A unidirectional **payment channel**. The agent locks a deposit once. While traffic
flows it signs off-chain EIP-712 receipts ("channel 7 owes 0.031 tUSD8 in total"). The node closes once
with the latest receipt; the rest is refunded in the same transaction. Every payment is a signature,
not a transaction.

**Measured on testnet (7 Dec 2026):** 10 agents, **153 off-chain payments → 18 on-chain transactions**
during the session (plus one later close by the node), 45.27 MB carried, and 3 of 3 attacks blocked.
The same payments as token transfers would have used ≈2.7× the gas. Details:
[Testnet run](#testnet-run).

## Why QDay

Payments settle on QDay, a post-quantum-oriented chain that stays EVM compatible, so a standard
Solidity contract and standard tooling are all PayGuard needs. Agents pay often and in small amounts;
at about 1 gwei, opening and closing a channel costs a fraction of a cent in tQDAY, and everything in
between stays off chain. Today the receipts are signed with EIP-712 / ECDSA, because that is what the
EVM can verify; post-quantum receipts are on the [roadmap](#roadmap-and-business-model).

## How it works

```mermaid
flowchart LR
    subgraph AM["Agent machine"]
        A["AI agent or app"] -->|"HTTP / SOCKS5 on 127.0.0.1"| C["payguard client<br/>(wireproxy + session key)"]
    end
    C -->|"① open(): permit + deposit"| V[("ChannelVault<br/>Aevum 44005")]
    C -->|"② POST /v1/session (signed)"| D["PayGuard node<br/>(daemon + WireGuard)"]
    C <-->|"WireGuard tunnel"| D
    C -.->|"③ POST /v1/receipt (EIP-712), inside the tunnel"| D
    D --> I(("Internet"))
    D -->|"④ close(latest receipt)"| V
    V -->|"paid"| P["Provider wallet"]
    V -->|"rest refunded"| C
```

| Step | On chain? | What happens |
|---|---|---|
| ① **Open** | 1 tx | The agent locks a tUSD8 deposit in `ChannelVault` with an EIP-2612 permit (no separate approve). It names a fresh **session key** as the channel's signer and sets an **expiry**. |
| ② **Session** | no | The session key signs "bind this WireGuard key to channel N". The node checks the channel on chain and adds exactly one peer. |
| ③ **Pay per MB** | no | The node meters the tunnel every second. The client signs a cumulative receipt every few hundred KB; the node serves at most 1 MB of credit ahead of payment and cuts off a peer that stops paying. |
| ④ **Close & refund** | 1 tx | On goodbye, budget used, STOP or 15 minutes before expiry, the node calls `close()` with the latest receipt: it is paid, and the rest goes back to the agent. If the node never closes, the agent calls `refund()` after expiry. |

Design and rules: [docs/DESIGN.md](docs/DESIGN.md) · daemon internals: [docs/DAEMON.md](docs/DAEMON.md).

## Quick start (for judges: no wallet, no test tokens)

Needs Docker (Docker Desktop, colima or OrbStack) with about 2 CPUs and 4 GB of memory. Nothing else.

```bash
git clone https://github.com/zlixas/payguard && cd payguard
./demo/up.sh offline          # builds the image, starts a local chain, one node, 10 agents, the panel
# then open http://127.0.0.1:8080 in a browser (if 8080 is taken: PANEL_PORT=8088 ./demo/up.sh offline)
./demo/down.sh                # stop and delete everything
```

Offline mode runs the **real daemon, client and contract** against a local Shanghai anvil chain with a
mock tUSD8, so it needs no keys or faucet. In a few minutes you see:
- 7 honest research agents browse a local corpus through the node's WireGuard tunnel and pay per MB until their budgets are used;
- 3 attackers (forged receipts, stops paying, second WireGuard key) are refused and cut off;
- a paper receipt for every channel, checked against the chain's `ChannelClosed` event, with PNG and Print;
- a **STOP** button per honest agent: instant revocation, with the close and refund on screen.

Walkthrough of the demo and its agents: [docs/DEMO.md](docs/DEMO.md). The same demo against the real
testnet is `./demo/up.sh testnet` (funding plan, confirmation and clean-up are described there).

## Testnet run

One real run of the Docker demo on QDay Aevum Testnet, 7 Dec 2026, 20:49–21:03 (UTC+3), at a **demo
price of 0.01 tUSD8/MB** (the real price is set by each provider). Every transaction below succeeded;
the explorer links were checked one by one. Full notes: [docs/TESTNET-RUN.md](docs/TESTNET-RUN.md).

- **153 off-chain payments → 18 on-chain transactions** while the session ran (10 opens, 8 closes).
  The node closed Trudy's channel by itself afterwards, 15 minutes before expiry (#19).
- Node earned **0.451286 tUSD8**; 7 of 7 honest receipts match the chain; 3 of 3 attacks blocked.
- Gas used 2,570,174 for the session vs. 6,958,287 for the same payments as token transfers.

| Agent | Role | Channel | Used | Receipts | Paid (tUSD8) | Refunded | Status | Open tx | Close tx |
|---|---|---|---|---|---|---|---|---|---|
| Ada | honest | #3 | 7.53 MB | 30 | 0.079006 | 0.000994 | settled | [0x502d221a…](https://explorer-test.qday.info/tx/0x502d221a27d7c4fc459386d3e039cc2e486060872cfa255893706fde072deeaf) | [0xf7ba8b82…](https://explorer-test.qday.info/tx/0xf7ba8b8247986323a4436bfdb852454fd77b473475133b1ad9c59ff4518e15b5) |
| Grace | honest | #4 | 6.55 MB | 23 | 0.06762 | 0.00238 | settled | [0x98847161…](https://explorer-test.qday.info/tx/0x98847161362ef4b5e450d56dcb7889dd7fbdf6c03361031f81264e23bb7e0920) | [0xff2a8c12…](https://explorer-test.qday.info/tx/0xff2a8c124ca5d03ac2ed1a326ddea077e1d17d8408d1cd9e049e15d0871c93e4) |
| Alan | honest | #5 | 5.56 MB | 19 | 0.058115 | 0.001885 | settled | [0x953d1a7e…](https://explorer-test.qday.info/tx/0x953d1a7e721b1a3db0e2f742e0b452e87b035899e5903d84b488e69ba4ea5943) | [0xf0257c55…](https://explorer-test.qday.info/tx/0xf0257c55aae89d9c66dd2738392fca3982c8d0467ac9132e98393e1cbf2ec9bb) |
| Barbara | honest | #7 | 5.51 MB | 16 | 0.056419 | 0.003581 | settled | [0xbe1d2c62…](https://explorer-test.qday.info/tx/0xbe1d2c62b7f2ee7bf012665cd45528dea2107039f8da4a301b71fb1f78b2ffb7) | [0x7c632672…](https://explorer-test.qday.info/tx/0x7c632672f87eec57603b09fb0983e409e5c06afe479191d68ee160e52a1bf504) |
| Claude | honest | #8 | 4.5 MB | 17 | 0.049876 | 0.000124 | settled | [0x4c31f637…](https://explorer-test.qday.info/tx/0x4c31f6379ee3b26a99cf70a79758f7c966fb09149d56f5f578bd5274fe74bebd) | [0x513612bf…](https://explorer-test.qday.info/tx/0x513612bfaa88c009ccabe687d57d4f72d03916d7d70ab78b8f8e0710050b7c2a) |
| Edsger | honest | #6 | 4.5 MB | 17 | 0.047389 | 0.002611 | settled | [0xd8905ae6…](https://explorer-test.qday.info/tx/0xd8905ae649844ce85bf45caad39de90eeb281eae6dbbca42dd048bb662f39338) | [0xd0c11f43…](https://explorer-test.qday.info/tx/0xd0c11f437f5c0fb105edfad7f705fd3b56289ec5ab9a132d0b9dd90ad8e21b2d) |
| Hedy | honest | #10 | 4.51 MB | 17 | 0.049255 | 0.000745 | settled | [0x903267cc…](https://explorer-test.qday.info/tx/0x903267cc387593e1b82cb105c0321cb08941637d942f6ccae33218742dd8ff80) | [0x721ed089…](https://explorer-test.qday.info/tx/0x721ed0899d33707548037a5a15ab65b6d1bc315bf7f6d29fc47f8ffcb015d450) |
| Mallory | forged | #11 | 1.41 MB | 0 | — | — | CUT OFF | [0x1adfb468…](https://explorer-test.qday.info/tx/0x1adfb4681d95970c036e31a64a844d8a41a3b948ca4d4f6a7fef72b97c98bf8e) | — |
| Trudy | nopay | #12 | 3.18 MB | 6 | 0.018333 | 0.031667 | CUT OFF, closed by the node | [0xc879f4e0…](https://explorer-test.qday.info/tx/0xc879f4e0a676ddd30b49205c7ed475e16acebdb0cd1972fc06fd29d09c9d982b) | [0xcc049ae0…](https://explorer-test.qday.info/tx/0xcc049ae0e74362ddd6eb77295348a9595c0a707958018bf1cdb42aca9be643c1) |
| Eve | twokeys | #9 | 2.03 MB | 8 | 0.025273 | 0.004727 | settled | [0xc6b0b2e2…](https://explorer-test.qday.info/tx/0xc6b0b2e28ebcbf83109f075d4f23bca195f3d28259b15ffaea57af2feedfa072) | [0x4f0c9bd6…](https://explorer-test.qday.info/tx/0x4f0c9bd64ed2432f96fc7991fed3c60b1931a2cfd82f9bc50e3432ef633ec62a) |

| Honest receipt (Ada) | Attacker receipt (Mallory) | Session receipt |
|---|---|---|
| ![Ada's receipt, verified on chain](docs/img/testnet-receipt-honest.png) | ![Mallory's rejected receipt](docs/img/testnet-receipt-attacker.png) | ![Session receipt](docs/img/testnet-receipt-session.png) |

## Platform integration

The starter kit recommends writing scoped sessions, budgets, expiry and revocation into your own
contract. PayGuard does exactly that in `ChannelVault`, with no account abstraction needed:

| Platform concept | PayGuard | Enforced by |
|---|---|---|
| **Scoped session key** | The channel's `signer`: a fresh key made on the agent's device for one channel. It can only sign receipts for that channel, never move funds. | `ChannelVault.close()` accepts only the signer's receipts; `open()` rejects `signer == provider`. |
| **Spend cap (budget)** | The channel's `deposit`. No receipt can pay more. | `close()` reverts with `AmountExceedsDeposit`. |
| **Session expiration** | The channel's `expiry`. The node must close before it; the agent may refund only after it. | `close()` / `refund()` time windows, which never overlap. |
| **Instant revocation** | STOP in the panel, or `goodbye` from the client: the node stops serving and closes now, refunding the rest. A key that stops signing is cut off within the 1 MB credit. | Daemon (`/v1/goodbye`, per-second metering); on chain, the unused deposit always returns to the agent. |
| **Gasless approval** | EIP-2612 `permit` on tUSD8 inside `open()`. | tUSD8 (`version "2"` domain). |
| **Verifiable receipts** | EIP-712 receipts; panel receipts checked against `ChannelClosed` events. | `hashReceipt()` on chain; same hashing in `@payguard/protocol`. |

## Security

**Contract rules** ([`ChannelVault.sol`](contracts/src/ChannelVault.sol), ~130 lines, OpenZeppelin `ECDSA`, `EIP712`, `SafeERC20`):
- only the `provider` may `close()`, only before `expiry`; only the `user` may `refund()`, only from `expiry` on;
- receipts must be signed by the channel's `signer` (low-s only; high-s twins are rejected) and are bound to channel, vault and chain;
- payouts go only to the channel's own `provider` and `user`; no admin, no upgrade, no sweep.

**Tests**

| Suite | Count | What |
|---|---|---|
| Foundry unit | 24 | every revert path, receipt replay across channels, permit front-running, tampered amounts |
| Foundry fuzz | 1 (256 runs) | close conserves funds for any amount |
| Foundry invariant | 4 | vault covers open deposits; honest users never overpay; only authorized calls succeed; legitimate calls never fail |
| Foundry fork (real tUSD8) | 6 | real permit open/close, refund, forged receipt, permit domain, **deployed bytecode = this source** |
| TypeScript (`node --test`) | 104 | protocol (21), client (31), daemon (44, incl. an end-to-end run on anvil), demo (8) |

**Attacks in the demo** (each attacker uses the real client and breaks exactly one rule):

| Attacker | Tries | Result on testnet |
|---|---|---|
| Mallory | receipts signed by a stranger's key, amount changed after signing, high-s copy | 5× `bad_signature`, cut off after 1.41 MB, paid **0**; provider loss bounded by the 1 MB credit + 2 s at the peer rate |
| Trudy | pays 6 receipts, then stops | cut off; reconnect refused `debt_unpaid`; the node closed with her last valid receipt (0.018333) |
| Eve | second WireGuard key on the same channel | refused `channel_bound_to_other_key`; settled honestly |

**Found and fixed during development**
- **High-s signatures:** viem accepts high-s ECDSA signatures; OpenZeppelin's `ECDSA.recover` rejects them. The daemon would have accepted receipts it could never settle. The protocol package now rejects them (test: `a high-s copy of a valid signature is rejected`).
- **DNS rebinding / CSRF on the panel:** a web page could have pressed STOP through a rebinding hostname. Browser routes now answer only on a loopback `Host`; STOP needs a custom header; agent routes need a bearer token ([a947322](https://github.com/zlixas/payguard/commit/a947322)).
- **Wallet isolation:** testnet agents first shared one keystore password. Each container now gets only its own keystore (read-only) and its own password (Docker secret), so one attacker cannot unlock another wallet ([39d2be6](https://github.com/zlixas/payguard/commit/39d2be6)).
- **Lost goodbye:** the daemon removed the peer before answering `goodbye`, so the reply never arrived and clients reported a failed close. Goodbye now only marks the channel; the next settle pass removes the peer after closing.

Keys: no private key is in the repo or its history; wallets live in encrypted keystores, `.env` holds addresses only.

## Judging criteria

| Criterion | Where to look |
|---|---|
| **User experience** | Panel: hero counter, 4-step explainer, plain-English errors, icon + text statuses, responsive; paper receipts with PNG/Print/QR; one-command start ([Quick start](#quick-start-for-judges-no-wallet-no-test-tokens)) |
| **Demo** | `./demo/up.sh offline` (no wallet) and a real [testnet run](#testnet-run) with 19 explorer-linked transactions, failures included |
| **Documentation** | This README, [DESIGN](docs/DESIGN.md), [DAEMON](docs/DAEMON.md), [DEMO](docs/DEMO.md), [DEPLOY](docs/DEPLOY.md), [TESTNET-RUN](docs/TESTNET-RUN.md); [API](#api) and [environment](#environment-variables) below |
| **Innovation** | Streaming micro-payments for agents over a real network service: one deposit, per-MB signed receipts, one close; WireGuard peer bound to the channel |
| **Technical quality** | 35 contract tests (unit, fuzz, invariant, fork with bytecode proof) and 104 TypeScript tests; Shanghai-safe build; the daemon writes each receipt to SQLite before acknowledging it and treats resends as idempotent |
| **Real-world utility** | Agents (and people) buying bandwidth by the MB with an exact cap and a refund; providers paid without trusting the buyer; see [Business model](#roadmap-and-business-model) |
| **Safety & controls** | [Platform integration](#platform-integration) (session key, cap, expiry, revoke); [Security](#security); keystores + Docker secrets, loopback-only ports |

## API

The node's HTTP API (schemas: [`packages/protocol/src/api.ts`](packages/protocol/src/api.ts)). Integers travel as decimal strings.

```http
GET /v1/info                         → 200
{ "chainId": 44005, "vault": "0x5fCd…6cc6", "provider": "0x…",
  "token": { "address": "0x4565…3483", "symbol": "tUSD8", "decimals": 6 },
  "pricePerMB": "1000",
  "billing": { "bytesPerMB": "1000000", "directions": "rx+tx", "counted": "…",
               "creditBytes": "1000000", "meterIntervalSec": 1, "peerRateBytesPerSec": "6250000" },
  "minRemainingSec": 900, "closeMarginSec": 900 }

POST /v1/session                     (public; EIP-712 "Session" signed by the channel's signer)
{ "channelId": "7", "wgPublicKey": "<base64>", "issuedAt": 1796665778, "signature": "0x…65 bytes" }
→ 200 { "serverPublicKey": "…", "endpoint": "198.18.0.2:51820", "clientAddress": "10.8.0.7",
        "pricePerMB": "1000", "creditBytes": "1000000", "meterIntervalSec": 1,
        "receiptUrl": "http://10.8.0.1:7001/v1/receipt" }

POST /v1/receipt                     (inside the tunnel; EIP-712 "Receipt", cumulative)
{ "channelId": "7", "cumulativeAmount": "31000", "signature": "0x…" }
→ 200 { "acceptedAmount": "31000", "billedBytes": "3012480", "owedAmount": "30125", "creditLeftBytes": "875000" }

POST /v1/goodbye   {}                → 200 { "closing": true }   (inside the tunnel)

Errors → 4xx { "error": "bad_signature" | "debt_unpaid" | "channel_bound_to_other_key" | …, "message": "…" }
```

## Environment variables

`.env` (copied from [`.env.example`](.env.example)) holds **addresses only**; keys live in Foundry keystores.

| Variable | Used by | Meaning |
|---|---|---|
| `AEVUM_RPC_URL` | contracts, fork tests | `https://rpc-test.qday.info`; fork tests skip without it |
| `VAULT_ADDRESS`, `VAULT_DEPLOY_BLOCK`, `PROVIDER_ADDRESS` | fork tests | turn on the deployed-bytecode check |
| `AEVUM_FORK_BLOCK` | fork tests | pin a block for reproducible runs |
| `PANEL_PORT` | `demo/up.sh` | panel port on 127.0.0.1 (default 8080) |
| `DEMO_NODE_ADDRESS` | `demo/up.sh testnet` | address of the demo node's keystore (checked at start) |
| `COLLECT_RPC_URL` | `collect.ts` | rehearse the clean-up against a local fork |
| `PAYGUARD_CONFIG` | daemon | config path (default `/etc/payguard/daemon.json`) |
| `CREDENTIALS_DIRECTORY` | daemon | set by systemd; holds the keystore password |
| `PAYGUARD_WIREPROXY` | client | wireproxy binary (default `~/.payguard/bin/wireproxy`) |
| `PAYGUARD_EXIT_URL` | client | the exit check URL (default: a Cloudflare trace) |

## Deployment and proof

| | |
|---|---|
| ChannelVault | [`0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6`](https://explorer-test.qday.info/address/0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6) |
| tUSD8 | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |
| Demo node (provider in the testnet run) | [`0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84`](https://explorer-test.qday.info/address/0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84) |
| Deploy tx | [`0xb38474e2…39ebab3f`](https://explorer-test.qday.info/tx/0xb38474e230759a037354dd534ed640c44682d80901a68c0f4840b59b39ebab3f) (block 3568366) |
| Deployed commit | [`4cb2fc6`](https://github.com/zlixas/payguard/tree/4cb2fc6f27e0f9ec9d576ecfddb3e93c7b5b7a06/contracts/src/ChannelVault.sol); the source is unchanged since |
| Source verified on explorer (Exact Match) | [explorer-test.qday.info/…/0x5fCd…6cc6?tab=contract](https://explorer-test.qday.info/address/0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6?tab=contract) |
| Compiler | solc 0.8.28, optimizer 200 runs, `evm_version = "shanghai"` |

**Bytecode proof.** A fork test rebuilds the vault from this source and compares it with the chain. It
forks one block before the deployment, deploys from the same deployer at the same nonce, and requires
the same address and byte-for-byte the same runtime code:

```bash
cd contracts
AEVUM_RPC_URL=https://rpc-test.qday.info \
VAULT_ADDRESS=0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6 VAULT_DEPLOY_BLOCK=3568366 \
PROVIDER_ADDRESS=0x1CDf3FEF634C1c1607d8B7Fd7C373DA8Ef1EC236 \
forge test --match-path 'test/fork/*'      # test_Fork_DeployedVaultMatchesThisSource
```

Before the demo, [`SmokeTest.s.sol`](contracts/script/SmokeTest.s.sol) ran the flow once on the live vault: permit
[open](https://explorer-test.qday.info/tx/0x788b394718e45462e4db90ad61daf30aa4c37dba70bc330062ab9023117fd06e) of channel #1 with 1 tUSD8, then
[close](https://explorer-test.qday.info/tx/0x78557a429e07418d57f42c7c3f5d4c664441b86984c8611b17156422dc02a328) with a 0.5 tUSD8 receipt (record in `contracts/broadcast/SmokeTest.s.sol/44005/`).

## Known constraints

- **Demo price:** the demo runs at 0.01 tUSD8/MB so a few minutes move visible money; the first public node charged 0.001 tUSD8/MB, and each provider sets its own.
- **Explorer verification:** the starter kit says it is "not working yet", but ChannelVault is verified; the bytecode proof above can also be reproduced independently.
- **ERC-8004:** the QDay ERC-8004 identity registry is closed for this challenge, so the client pins each node by provider address and WireGuard key (a pin file from the node's operator) instead of an on-chain identity.
- **One node per channel, one provider per run:** there is no node directory or reputation yet.
- **macOS reference client:** the client is tested on macOS; Linux agents run it in the Docker demo. `--full-tunnel` needs sudo and wireguard-tools.
- **No public node:** the first deployment (a VDS, early December 2026) has been shut down and is no longer reachable; the demo runs locally with Docker Compose. [docs/DEPLOY.md](docs/DEPLOY.md) has the one-shot Debian 12 installer for your own node.
- **Credit risk:** a node serves up to 1 MB ahead of payment (0.01 tUSD8 at the demo price), plus about 2 s at the per-peer rate limit.

## Roadmap and business model

**Roadmap**
1. Node directory with price, region and uptime; the client picks and pins a node.
2. Channel top-up and re-use, so long sessions do not reopen.
3. Provider identity on ERC-8004 once the registry opens; reputation from settled channels.
4. Linux and mobile clients; an SDK so any agent framework can buy bandwidth with one call.
5. The same channel for other metered services (API calls, compute, storage).
6. ML-DSA-signed receipts once QDay's post-quantum signature support reaches the EVM.
7. A WireGuard preshared key agreed with ML-KEM, so recorded tunnel traffic stays private against a
   future quantum attacker (building on [easylock](https://github.com/zlixas/easylock)'s ML-KEM).
8. External audit of `ChannelVault`, then mainnet tUSD8.

**Business model.** Providers set their own price per MB and keep what they earn; PayGuard takes no cut
on chain. Revenue comes from around the protocol: a curated node directory (listing fee or a small
take rate on directory-routed channels), managed nodes for operators, and fleet plans for agent
platforms that need many capped, revocable sessions.

## Repository layout

```
contracts/           Foundry project: ChannelVault, unit/fuzz/invariant/fork tests, deploy + smoke scripts
packages/protocol/   shared EIP-712 receipts and sessions, pricing, API schemas, keystores
packages/daemon/     provider daemon: WireGuard, metering, receipts, settlement, SQLite state
packages/client/     reference client (`payguard connect`, `payguard run`)
packages/demo/       Docker demo: agents, attackers, panel, testnet wallets/funding/collect
demo/                compose files, up.sh/down.sh, agent roster
deploy/              one-shot Debian 12 installer and its templates
docs/                design, daemon, deployment, demo and testnet-run notes
```

## Client and your own node

Run a node on a Debian 12 server with the one-shot installer ([docs/DEPLOY.md](docs/DEPLOY.md)), then on a Mac:

```bash
pnpm install
pnpm payguard setup                                   # once: the sha256-pinned wireproxy into ~/.payguard/bin
pnpm payguard connect --node https://<your-node> --pin-file node-pin.json --budget 0.2   # SOCKS5 127.0.0.1:1080, HTTP 127.0.0.1:1081
pnpm payguard run --node https://<your-node> --pin-file node-pin.json --budget 0.01 -- <command>   # one program, then close
```

The client only talks to a pinned node. The pin file comes from the node's operator, not from the
node: `{ "url", "provider", "wgPublicKey", "endpoint" }` (or set `PAYGUARD_PIN_FILE`). A node whose
`/v1/info` or WireGuard key differs from its pin is refused before any money moves.

The client is an app-level proxy by default: no routes, DNS or sudo, both ports behind a per-session
login. `--full-tunnel` routes the whole Mac with wg-quick instead.

## Development

```bash
pnpm install                 # pnpm 10.34.9; versions published < 14 days ago are refused
pnpm typecheck && pnpm test  # protocol, client, daemon (end-to-end on anvil; needs `forge build`), demo
cd contracts && forge build && forge test
```

## Credits and licenses

PayGuard is MIT licensed ([LICENSE](LICENSE)). It does not include code from the Aevum Starter Kit; the
kit's docs informed the network settings (Shanghai EVM, legacy transactions, chunked `eth_getLogs`).

| Component | Use | License |
|---|---|---|
| [OpenZeppelin Contracts](https://github.com/OpenZeppelin/openzeppelin-contracts) v5.4.0 | `ECDSA`, `EIP712`, `SafeERC20`, permit interfaces | MIT |
| [forge-std](https://github.com/foundry-rs/forge-std) | contract tests | MIT / Apache-2.0 |
| [Foundry](https://github.com/foundry-rs/foundry) | build, tests, anvil | MIT / Apache-2.0 |
| [wireproxy](https://github.com/pufferffish/wireproxy) 1.1.3 (sha256-pinned) | userspace WireGuard → SOCKS5/HTTP proxy in the client | ISC |
| [wireguard-go](https://git.zx2c4.com/wireguard-go) (pinned commit) | userspace WireGuard on the demo node when the kernel lacks it | MIT |
| [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 1.4.4 (vendored, sha256-pinned) | QR codes on receipts | MIT |
| [viem](https://github.com/wevm/viem), [zod](https://github.com/colinhacks/zod), [undici](https://github.com/nodejs/undici) | chain client, schemas, HTTP proxy agent | MIT |
