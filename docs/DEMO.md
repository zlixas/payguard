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

`demo/up.sh testnet` runs the same network on QDay Aevum Testnet with real transactions. It shows a
funding plan and asks before sending anything (see [Testnet mode](#testnet-mode)).

> **Demo price:** 0.01 tUSD8 per MB, so that a budget of a few cents runs out in a minute or two and
> you can watch it happen. The real price is set by each provider; the public node charges 0.001 tUSD8/MB.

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
- **Pinning:** the node writes its WireGuard key and address to the shared volume, and agents pin it from there. The node API is plain HTTP on the closed compose network; the public node uses TLS.
- **Network range:** 198.18.0.0/24 (RFC 2544 benchmarking space) is not one of the private ranges the node's firewall drops for tunnel traffic. The offline corpus is therefore reached through the tunnel just like a public site, and the exit check sees the node's address.
- **Pinned dependencies:** every image is pinned by digest. wireproxy is checked against a pinned sha256, and wireguard-go is built from a pinned commit.
- **Fresh runs:** `up.sh` starts each run from empty volumes. In offline mode, all keys come from anvil's public development mnemonic.

## Testnet mode

Testnet mode is in progress. It will use:
- a separate `demo-node` wallet as the provider, so the demo never touches the public node's wallet or nonces;
- ten throwaway agent wallets, funded from `provider` with small amounts (under 1 tUSD8 in total);
- keystores mounted read-only, and passwords as Docker secrets.

Every transaction is shown as a plan first and needs confirmation.
