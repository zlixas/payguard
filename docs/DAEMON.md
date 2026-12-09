# Provider daemon design

The provider daemon runs on the VPN server. It does five jobs:
- admits WireGuard peers for open channels,
- meters their traffic,
- collects signed receipts,
- cuts off peers that stop paying,
- settles each channel on chain with `close()` before it expires.

It is written in TypeScript with viem.

The contract-level rules it must follow are in [DESIGN.md § Provider daemon rules](DESIGN.md#provider-daemon-rules).

## First deployment (historical)

> This was the first deployment (early December 2026), on the VDS `188.240.81.16`
> (`188-240-81-16.sslip.io`). That server has been shut down; the node is no longer reachable.
> The demo now runs locally with Docker Compose (see [DEMO.md](DEMO.md)).

The first public node ran on this setup, which is what [`deploy/install.sh`](../deploy/install.sh) still
produces on any Debian 12 server:

| | |
|---|---|
| Server | a VDS with Debian 12, kernel 6.1 (VMware guest, so the WireGuard kernel module was available), 4 CPU / 5.8 GB RAM |
| Public name | the server's `<ip-with-dashes>.sslip.io` name. sslip.io resolves the name to the embedded IP, so no domain purchase was needed. |
| TLS | Let's Encrypt via Caddy, using the **TLS-ALPN-01** challenge on 443. Port 80 stayed closed. |
| Open ports | `22/tcp` (SSH, key only), `443/tcp` (handshake API), `51820/udp` (WireGuard) |
| Process | systemd unit `payguard-daemon`, running as the unprivileged user `payguard` with only `CAP_NET_ADMIN`, which `wg set` needs. |

Static setup is done once by [`deploy/install.sh`](../deploy/install.sh) ([DEPLOY.md](DEPLOY.md)):
- `wg-quick@wg0` with server address `10.8.0.1/16`, `ListenPort 51820`, MTU 1420,
- NAT,
- nftables rules,
- per-peer rate limits as nftables rules keyed by tunnel address.

At runtime the daemon only adds and removes WireGuard peers.

## Architecture

```
 Client (user's device)                    Node server
 ┌──────────────────────┐   HTTPS :443   ┌─ Caddy ─▶ http.ts public (127.0.0.1:7000) ──────────┐
 │ session key (signer) │ ── session ───▶│                   │                                  │
 │ WG private key       │                │                   ▼                                  │
 │                      │ ═ WG UDP ═════▶│ wg0 ◀── wg.ts ── service.ts ──▶ store.ts (SQLite)   │
 │                      │ ─ receipts ───▶│ http.ts receipts  ▲   │                              │
 │                      │  (in tunnel)   │ (10.8.0.1:7001) ──┘   └── chain.ts (viem) ───────────┼─▶ Aevum RPC
 └──────────────────────┘                └──────────────────────────────────────────────────────┘
```

| Module (`packages/daemon/src/`) | Responsibility |
|---|---|
| `config.ts` | Price, metering interval, credit, rate limits and addresses. Validated with zod; the daemon refuses to start on a bad value. |
| `chain.ts` | viem public and wallet clients over HTTPS. Aevum has no websockets, so it **polls** for `ChannelOpened` / `ChannelClosed` / `ChannelRefunded` logs in chunks of under 1000 blocks. It also sends `close()` and sweep transfers as legacy (type 0) transactions. |
| `http.ts` | Two `node:http` servers, no framework. The public one (`GET /v1/info`, `POST /v1/session`) sits behind Caddy. The receipt one (`POST /v1/receipt`) listens on `10.8.0.1:7001` only, so it is reachable only from inside the tunnel. |
| `service.ts` | The behaviour: admission, receipts, the metering tick, event sync, settlement and sweep. |
| `meter.ts`, `receipts.ts`, `policy.ts` | Pure rules (billing and credit, receipt checks, binding and timing) with no I/O. |
| `keystore.ts` | Decrypts the node keystore. |
| `wg.ts` | Thin wrapper around `wg`, called with `execFile` (no shell). Every argument is validated before use. |
| `store.ts` | SQLite persistence. |

`packages/protocol` holds the EIP-712 types and domains, the pricing math and the API schemas. The client will import the same package. Its tests must reproduce the receipt digest from the Solidity test `test_HashReceipt_MatchesManualEIP712`.

At startup the daemon computes one receipt digest locally and compares it with `vault.hashReceipt()` on chain. If they differ, it exits.

## 1. Session handshake

```
POST https://<node>/v1/session
{ channelId, wgPublicKey, issuedAt, signature, latestReceipt? }
```

`signature` is an EIP-712 signature by the channel's **session key**:
- type `Session(uint256 channelId,bytes32 wgPublicKey,uint64 issuedAt)`,
- domain `{ name: "PayGuard Session", version: "1", chainId: 44005, verifyingContract: vault }`.

The domain name differs from the receipt domain, so a session signature can never be replayed as a receipt, and a receipt can never be replayed as a session signature.

The daemon runs these checks in order. The cheap checks come first, so junk requests never reach the RPC.

1. `wgPublicKey` is 32 bytes of valid base64.
2. `issuedAt` is within ±60 s of the server clock. This limits replay.
3. The signature recovers to an address, and the channel is known from the `ChannelOpened` cache.
4. The recovered address equals the channel's `signer`.
5. Re-read on chain with `vault.channels(id)`: the channel is open, `provider == node address`, and `signer` matches.
6. `expiry − now ≥ 15 min (close margin) + 15 min (minimum session)`. Otherwise the request is rejected, because there would be no time to serve and settle.
7. Binding (DESIGN.md, "one WireGuard peer per channel"):
   - a channel with no key yet binds this key;
   - the same key reconnects;
   - a different key is rejected;
   - a WireGuard key already bound to another channel is also rejected.
8. If the channel was cut off for non-payment, `latestReceipt` must clear the debt before the peer is re-added.

On success the daemon allocates a `/32` from `10.8.0.0/16` and runs `wg set wg0 peer <pub> allowed-ips 10.8.x.y/32`. It returns:
- the server's WG public key and its endpoint (`wgEndpoint` in the config, e.g. `203.0.113.10:51820`),
- the client's tunnel IP,
- the **price locked for this session**,
- the credit,
- the receipt endpoint `http://10.8.0.1:7001/v1/receipt`.

## 2. Receipts (tunnel only)

```
POST http://10.8.0.1:7001/v1/receipt
{ channelId, cumulativeAmount, signature }
```

- The source IP identifies the peer, and the peer identifies the bound channel. A receipt for any other channel is rejected.
- Validation:
  - the signature recovers to `ch.signer` (EIP-712 digest equal to `hashReceipt`);
  - `cumulativeAmount ≥` the stored amount (equal is an idempotent resend, acknowledged without a write);
  - `cumulativeAmount ≤ deposit`.
- **Write before acknowledging.** The receipt is committed to SQLite and fsync'd, then mirrored to the backup file. Only after that does the daemon reply and extend the credit.
- Response: `{ acceptedAmount, billedBytes, owedAmount, creditLeftBytes }`. The client can compare it with its own count.
- **Live billing.** `billedBytes` is computed from a `wg show` reading at most 250 ms old, taken for the response, not from the last metering tick. The client caps its payments by this figure (§3), and at 50 Mbit/s a tick-old figure would lag by megabytes and get honest clients cut off; a simulation in `packages/client/test/usage.test.ts` shows both cases. Every peer add or remove drops the cached reading, so counters from before a re-add are never billed twice.
- A receipt equal to `deposit` triggers an immediate close (see §5).

```
POST http://10.8.0.1:7001/v1/goodbye     {}
```

The client is leaving (Ctrl+C or budget used). The daemon removes the peer, ends the session and, if it
holds a receipt, closes the channel on its next settlement pass instead of 15 minutes before expiry,
so the user gets the unused deposit back within minutes. Like receipts, only the tunnel's own peer can send it.

## 3. Metering and credit

- **Source.** Every **N = 1 s** (`meterIntervalSec`) the daemon reads `wg show wg0 transfer`, which gives rx and tx bytes per peer. **Both directions are billed.**
- **Rate.** Each peer is policed at **50 Mbit/s** (`peerRateBytesPerSec` = 6 250 000 bytes/s) in each direction. The daemon advertises it in `/v1/info`, and the client scales its receipt spacing and prepayment to it.
- **Provider's worst case per channel** = credit + rate × (N + one interval of grace) = 1 MB + 6.25 MB/s × 2 s = **13.5 MB** (0.0135 tUSD8 at the default price). With the earlier 2 s interval it would be 26 MB; at 10 Mbit/s and 2 s it was 6 MB. Simulated in `packages/daemon/test/meter.test.ts`.
- **What is counted.** The counter is WireGuard's view of **encrypted** traffic, so WireGuard's own overhead is billed too:
  - the 16-byte data header and 16-byte auth tag per packet,
  - padding of each packet to a multiple of 16 bytes,
  - handshake and keepalive messages.

  For full-size packets this is about 2–3 % on top of the inner traffic; for small packets (DNS, ACKs, VoIP) it is much more. The outer IP/UDP headers are not counted. The Docker demo (§9) measures the real overhead against a known download and records the number here.
- **Unit.** 1 MB = **1 000 000 bytes** (not MiB).
- **Credit.** The provider extends **1 MB of credit**: a user may consume up to 1 MB beyond what their latest receipt covers.
  - `paidBytes = latestReceipt / pricePerByte`
  - If `billedBytes > paidBytes + 1 MB`, the peer gets one more interval of grace.
  - If the debt is still above the credit after that interval, the daemon runs `wg set wg0 peer <pub> remove` and the session is marked `cut_off`.
  - **Client payment policy.** The credit must cover the client's receipt interval plus the traffic
    that flows while a receipt is in transit. Paying *after* use every 0.5 MB fails at full speed once
    latency passes ~0.4 s, because 0.5 MB + 1.25 MB/s × latency > 1 MB, and an honest client gets cut off.
    The reference client therefore stays paid ahead and re-signs often, both scaled to the node's rate:
    at 10 Mbit/s **0.5 MB ahead, a receipt every 0.25 MB**; at 50 Mbit/s **2 MB ahead, a receipt every
    ~0.52 MB** (`policyFor` in `packages/client/src/usage.ts`). Each receipt covers the smaller of:
    - its own count + the prepayment, and
    - the node's last reported bill + what the client has used since that report + the credit + the prepayment.

    The second bound keeps payments tied to what the node actually measured: a client whose own count
    runs high, or starts high, still pays only about the node's figure. The "used since that report"
    term covers the traffic between the node's reading and the client's next receipt.
    Capping at "node bill + credit" alone gets an honest client cut off at 10 Mbit/s; a mutation test
    in `packages/client/test/usage.test.ts` shows it.
  - **What the client counts.** In the default app-level proxy mode, wireproxy's `/metrics` gives the
    exact encrypted rx/tx bytes, the same quantity the node bills. In `--full-tunnel` mode, macOS only
    exposes the inner traffic of the utun interface, so the client adds an upper bound for WireGuard's
    overhead, and counts from its first reading after `wg-quick up`, because macOS reuses utun
    interfaces without always resetting their counters.
- **Counter resets.** The WG counters restart from 0 when the interface restarts or a peer is re-added. The daemon stores the last raw reading per peer and a running `billedBytes` total. A reading lower than the previous one is treated as a reset; the total is never decreased.
- **Deposit cap.** When `billedBytes` approaches `deposit / pricePerByte`, the credit shrinks so the owed amount can never exceed the deposit.

## 4. Price

- `pricePerMB` is set in config in tUSD8 base units (6 decimals). The default is `1000` = **0.001 tUSD8 / MB**, so 1 tUSD8 buys 1000 MB.
- The price is locked into the session at handshake time. Changing the config affects new sessions only.
- `GET /v1/info` publishes:
  ```json
  {
    "chainId": 44005,
    "vault": "0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6",
    "provider": "<node address>",
    "token": { "address": "0x456569838f1d43009A91ebA4263147Afd7233483", "symbol": "tUSD8", "decimals": 6 },
    "pricePerMB": "1000",
    "billing": {
      "bytesPerMB": "1000000",
      "directions": "rx+tx",
      "counted": "<BILLING_DESCRIPTION from @payguard/protocol>",
      "creditBytes": "1000000",
      "meterIntervalSec": 1,
      "peerRateBytesPerSec": "6250000"
    },
    "minRemainingSec": 1800,
    "closeMarginSec": 900
  }
  ```
  Unsigned integers are decimal strings, because JSON numbers lose precision above 2^53.
  The exact schemas are in `packages/protocol/src/api.ts`.

## 5. Settlement (`close()`)

A close is triggered by any of:
- **(a)** `now ≥ expiry − 15 min`: remove the peer, then `close(latestReceipt)`;
- **(b)** a receipt equal to `deposit`: close at once;
- **(d)** a `goodbye` from the client (see §2): close now with the latest receipt;
- **(c)** the operator, by hand with `cast send` and the receipt backup file (see [DEPLOY.md](DEPLOY.md#operating)).

With no receipt (amount 0) the daemon does not close, and the user takes the deposit back with `refund()` after expiry.

How a close is sent:
- The transaction is legacy (type 0) and its hash is written to `closes` before it is broadcast.
- The receipt is polled until the transaction is mined. A dropped transaction is re-sent with the same nonce and a higher gas price.
- If the channel is still open at `expiry − 5 min`, the daemon raises an alarm in the log (and through a webhook if one is configured).
- `ChannelClosed` / `ChannelRefunded` events close the local record. A `ChannelExpired` revert is logged as a loss.

Gas cost at the observed 1 gwei: `close()` uses ~84k gas ≈ 0.00008 tQDAY. 0.05 tQDAY of gas covers several hundred closes.

## 6. Keys and earnings

### Two wallets

- **`node`** (hot) is generated for the daemon. It is the `provider` of every channel the daemon serves.
  - Its keystore lives at `/etc/payguard/node.keystore.json`, mode 0400, owner `payguard`.
  - Its password is passed with systemd `LoadCredentialEncrypted=` (`systemd-creds encrypt`), so it is never stored in plain text on disk or in the environment.
  - The daemon decrypts the Web3 v3 keystore (scrypt + AES-128-CTR, keccak MAC) with `node:crypto`. The decrypter is tested against a keystore made by `cast wallet new`.
- **`provider`** (cold) stays on the operator's machine and never touches the server.

### Earnings sweep

`close()` pays the `node` wallet, so earnings pile up on the server. The daemon therefore sweeps them:
- after each successful close, if the node's tUSD8 balance is above `sweepThreshold` (default 1 tUSD8), it transfers the **whole** tUSD8 balance to `sweepTo`;
- `sweepTo` is the cold `provider` address. It is set in config and logged at startup;
- tQDAY is not swept, because the node needs it for gas. The operator tops it up manually from `provider` when the low-gas warning fires (threshold: 0.01 tQDAY).

What this protects:
- If the server is compromised, the attacker can take at most the node's tQDAY plus the earnings below the sweep threshold.
- The attacker **cannot** take user deposits:
  - `close()` needs a receipt signed by the user's session key, and `cumulativeAmount` can never exceed what the user signed;
  - the attacker can only settle receipts that already exist, early. That pays the provider no more than it is already owed.
- An attacker with root could change `sweepTo`. That is why the threshold is low, and why the startup log line is worth watching.

A future contract version could separate the `closer` and `payee` roles, so the hot key could settle but earnings would go straight to the cold wallet. ChannelVault v1 pays `msg.sender == provider`, so the sweep is the v1 answer.

## 7. Abuse controls

The rules live in nftables and are installed once. The daemon never touches them.

- **Blocked egress from `wg0`:**
  - TCP **25, 465 and 587** (SMTP spam);
  - private and link-local ranges: `10.0.0.0/8` (except `10.8.0.1:7001`), `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, and `169.254.0.0/16`, which includes the hypervisor metadata service;
  - the server's own services, other than the receipt endpoint;
  - **peer-to-peer** traffic: `wg0 → wg0` forwarding is dropped.
- **Rate limits:**
  - **50 Mbit/s per peer** in each direction (`peerRateBytesPerSec` from `daemon.json`, rendered into the rules by `install.sh`), policed by nftables per tunnel address (a dynamic set with `limit rate over 6250 kbytes/second`); excess packets are dropped and TCP slows down;
  - a connection-count limit per peer (`ct count`);
  - a global cap on the number of concurrent peers (config).
- **API protection:**
  - per-IP request limits on the handshake API (Caddy plus an in-daemon token bucket);
  - a request body size limit;
  - signature recovery before any RPC call, and cached channel reads.
- **Logging:** only channel ids, byte counts, receipts and transaction hashes. Destinations users visit are never logged.

## 8. Persistence

SQLite in WAL mode with `synchronous=FULL` at `/var/lib/payguard/daemon.db`.

| Table | Contents |
|---|---|
| `channels` | id, user, signer, deposit, expiry, status (from events) |
| `sessions` | channel ↔ WG public key ↔ tunnel IP, locked price, state (`active` / `cut_off` / `ended`) |
| `receipts` | latest `cumulativeAmount` and signature per channel |
| `meter` | last raw rx/tx per peer, cumulative `billedBytes` |
| `closes` | tx hash, nonce, gas price, status |
| `cursor` | last fully processed block |

Every accepted receipt is also written as `/var/lib/payguard/receipts/<channelId>.json` (write to a temp file, fsync, rename). This copy is enough to call `close()` by hand with `cast` if the database is lost.

On startup the daemon:
1. replays logs from `cursor`;
2. reconciles `wg show wg0` with `sessions`: unknown peers are removed, and active sessions missing from `wg0` are re-added;
3. checks pending `closes` against the chain;
4. closes at once any channel already inside the 15-minute window.

## 9. Docker demo mode (submission backup)

`docker compose up` runs the whole flow on one machine with no testnet funds:

| Service | What it does |
|---|---|
| `chain` | `anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050`. Uses real tUSD8 code. |
| `setup` | Deploys ChannelVault with `forge script` and funds a demo user with tUSD8 (`anvil_setStorageAt` / deal). Writes the addresses to a shared volume. |
| `provider` | The daemon with `NET_ADMIN` and `/dev/net/tun`. If the host kernel has no WireGuard module, it uses `wireguard-go`. |
| `client` | Reference client: generates the session key, opens the channel with a permit, handshakes, brings up WireGuard, downloads a fixed-size file through the tunnel, and sends receipts. |
| `web` | A static file server, reachable only through the tunnel. |

The demo script then:
- calls `evm_increaseTime` so the daemon's 15-minute close fires;
- prints the final balances: user refund, node payment, vault 0;
- prints the measured WireGuard overhead (billed bytes vs. file size);
- runs two negative checks, which must both fail: a forged receipt, and a second WireGuard key on the same channel.

If the fork RPC is unreachable, `DEMO_OFFLINE=1` swaps in `MockTUSD8` on a plain anvil.
