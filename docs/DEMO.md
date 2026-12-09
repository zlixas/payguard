# PayGuard demo (Docker Compose)

One machine runs a complete PayGuard network:
- one node: the real daemon, WireGuard and the production firewall template;
- ten agents: seven honest research agents with different budgets and speeds, and three attackers;
- a live panel.

```bash
demo/up.sh offline                  # anvil + mock tUSD8: no real transactions
open http://127.0.0.1:8080          # PANEL_PORT=8088 demo/up.sh offline if 8080 is taken
demo/down.sh offline                # stop and delete the run's volumes
```

With `--wait` (`demo/up.sh offline --wait`), the chain, the node and the panel start first and the
agents start when you press Enter, so the panel can be watched or recorded from the first moment.
Claude is the slow, longer-budget agent on purpose: it is the one to try **STOP** on.

**Live replay.** The page linked as "Live replay" in the README is a static, recorded replay of
[testnet run 2](TESTNET-RUN-2.md) (the run in the demo video): this panel, driven by the run's timeline instead
of a live node. It needs no Docker or wallet, and every transaction links to the explorer. Nothing in it is
live, and its STOP buttons are disabled. To run the real thing, use `./demo/up.sh offline` above. The
replay is built with `pnpm --filter @payguard/demo build:replay` from
[`packages/demo/src/panel/replay/`](../packages/demo/src/panel/replay/) (timeline: `run-2.json`).

`demo/up.sh testnet` runs the same network on QDay Aevum Testnet with real transactions. It shows a
funding plan and asks before sending anything (see [Testnet mode](#testnet-mode)).

> **Demo price:** 0.01 tUSD8 per MB, so that a budget of a few cents runs out in a minute or two and
> you can watch it happen. The real price is set by each provider; the first public node (now shut down) charged 0.001 tUSD8/MB.

## What you see

| Agent | Role | What happens |
|---|---|---|
| Ada, Grace, Alan, Barbara, Claude, Edsger, Hedy | honest researchers | Each opens a channel with a permit (one transaction) and reads its topics through the node with `payguard run`. It prints one line per page: size, bytes billed, cost. When its budget is used, `payguard run` sends it **SIGTERM**, says goodbye, and the node closes the channel; the unused deposit comes back. |
| Mallory | attacker: forged receipts | Sends receipts signed by a stranger's key, with the amount changed after signing, and as a high-s copy of a real signature. Every one is refused with `bad_signature`, and she is **cut off** once the credit is used. With no valid receipt the node collects nothing; her deposit is refundable after expiry. |
| Trudy | attacker: stops paying | Pays for 1.5 MB, then keeps downloading without paying. She is **cut off**, and reconnecting without a receipt that covers the debt is refused with `debt_unpaid`. The node settles with her last valid receipt. |
| Eve | attacker: second WireGuard key | With her channel's own session key she tries to bind a second WireGuard key, as a thief with a copied session key would. Refused with `channel_bound_to_other_key`. She then leaves honestly. |

The panel shows each agent's status, MB used and billed, tUSD8 paid, and its channel's open and close
transactions. **Transaction links come from the chain, not from the agents.** The top row shows what the
node earned, and how many attackers were stopped.

## How it is built

```
compose network 198.18.0.0/24
  provider  .2    daemon + wg0 (kernel WireGuard, or wireguard-go when the VM has no module)
                  + deploy/nftables.conf.in (NAT, per-peer policing, SMTP/private-range blocks)
  chain     .3    anvil --hardfork shanghai                        (offline mode)
  setup     .4    deploys MockTUSD8 + ChannelVault, mints, writes keystores (offline mode)
  panel     .5    :8080, published on 127.0.0.1 only
  library   .20   the offline "internet": one page per topic        (offline mode)
  agent-N   .10N  payguard run + research agent, or an attack; wireproxy in userspace
```

- **The node is the production daemon** with demo settings: 0.01 tUSD8/MB, 10 Mbit/s per peer, 1 MB credit, a 1 s meter.
- **Agents run without privileges:** all capabilities dropped, read-only root filesystem, `no-new-privileges`. They need none, because wireproxy runs WireGuard in userspace.
- **Pinning:** the node writes its WireGuard key and address to the shared volume, and agents pin it from there. The node API is plain HTTP on the closed compose network; a node installed with `deploy/install.sh` serves it over TLS.
- **Network range:** 198.18.0.0/24 (RFC 2544 benchmarking space) is not one of the private ranges the node's firewall drops for tunnel traffic. The offline corpus is therefore reached through the tunnel just like a public site, and the exit check sees the node's address.
- **Pinned dependencies:** every image is pinned by digest. wireproxy is checked against a pinned sha256, and wireguard-go is built from a pinned commit.
- **Fresh runs:** `up.sh` starts each run from empty volumes. In offline mode, all keys come from anvil's public development mnemonic.

## Testnet mode

Testnet mode runs the same demo with real transactions on QDay Aevum Testnet. The provider is a separate
`demo-node` wallet with its own nonces, never the `provider` wallet that receives the earnings. Each agent gets its
own throwaway wallet; every container sees only its own keystore (mounted read-only) and its own
password (a Docker secret). Every step that sends a transaction prints its plan first and asks for "yes".

1. `node packages/demo/src/wallets.ts` creates the ten agent wallets (sends nothing).
2. `node packages/demo/src/fund.ts` shows the funding plan, and `--send` funds the agents and the demo
   node from `provider` (0.53 tUSD8 and 0.04 tQDAY at the demo settings).
3. `./demo/up.sh testnet` starts the run. The panel is at http://127.0.0.1:8080.
4. Leave the stack up until the node has closed every channel it holds a receipt for. It does this
   15 minutes before the channel expires (about 45 minutes after the start).
5. `./demo/down.sh`, then `node packages/demo/src/collect.ts` shows what is left, and `--send`
   returns it all to `provider`. It first refunds expired channels with each agent's own key, then
   sends the tUSD8, then the tQDAY.

The first real run is recorded in [TESTNET-RUN.md](TESTNET-RUN.md).
