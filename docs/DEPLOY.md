# Deploying a PayGuard node

The installer, [`deploy/install.sh`](../deploy/install.sh), sets up a Debian 12 server as a PayGuard VPN node in one run. It is safe to re-run; to upgrade, repeat steps 1 and 3. On an upgrade, `cli.ts migrate-config` adds fields that newer
versions need to the existing `daemon.json` and prints what it changed; everything else in the config is kept.

What the installer does:
- installs the packages (`wireguard-tools`, `nftables`, `caddy`, unattended upgrades);
- installs Node.js, with its checksum pinned in the script;
- enables IPv4 forwarding and turns off LLMNR and mDNS;
- creates the `wg0` interface;
- installs the firewall (template: [`deploy/nftables.conf.in`](../deploy/nftables.conf.in));
- sets up Caddy with Let's Encrypt over TLS-ALPN-01, on `<ip-with-dashes>.sslip.io` (sslip.io resolves
  `1-2-3-4.sslip.io` to `1.2.3.4`, so no domain is needed);
- installs the `payguard-daemon` systemd service, which runs unprivileged with only `CAP_NET_ADMIN`.

The firewall:
- leaves only 22/tcp, 443/tcp and 51820/udp open;
- polices each peer at `peerRateBytesPerSec` from `daemon.json` (50 Mbit/s);
- blocks SMTP and private and metadata ranges, and blocks traffic between peers.

## Before the first install

- A Debian 12 **virtual machine** (KVM, VMware, Xen), x86_64 or arm64, with root access.
  Container-based VPS (LXC, OpenVZ) do not work: WireGuard needs a kernel interface, and systemd
  cannot give the service its encrypted credential there.
- A `node` keystore made with `cast wallet new ~/.foundry/keystores node`, funded with a little tQDAY for gas.
- The cold `provider` address. Swept earnings go there.

## Steps (run from the repository on your machine)

```bash
cd ~/payguard
SERVER=root@YOUR_SERVER_IP

# 1. The app: committed files only (git archive never includes .env or keys).
git archive --format=tar HEAD | ssh $SERVER '
  rm -rf /opt/payguard/app.new && mkdir -p /opt/payguard/app.new &&
  tar -x -C /opt/payguard/app.new &&
  rm -rf /opt/payguard/app && mv /opt/payguard/app.new /opt/payguard/app'

# 2. The node keystore. The file is encrypted; the installer asks for its password once.
ssh $SERVER 'install -d -m 0750 /etc/payguard'
scp ~/.foundry/keystores/node $SERVER:/etc/payguard/node.keystore.json

# 3. Install. -t gives the password prompt and the firewall confirmation a terminal.
ssh -t $SERVER 'bash /opt/payguard/app/deploy/install.sh \
  --node-address YOUR_NODE_ADDRESS \
  --sweep-to YOUR_PROVIDER_ADDRESS'
```

After the firewall is applied, the installer waits for you to open a **second** SSH session. It removes the firewall again after 3 minutes unless you type `yes`. Keep the first session open until then.

## Where things live on the server

| Path | What |
|---|---|
| `/opt/payguard/app` | the app (read-only to the service) |
| `/etc/payguard/daemon.json` | config; kept across re-runs |
| `/etc/payguard/node.keystore.json` | node keystore, mode 0400, owner `payguard` |
| `/etc/payguard/node-keystore-password.cred` | keystore password, encrypted with `systemd-creds` |
| `/var/lib/payguard/daemon.db` | SQLite: channels, sessions, receipts, meters, closes |
| `/var/lib/payguard/receipts/<id>.json` | backup copy of each channel's latest receipt |
| `/etc/wireguard/wg0.key` | WireGuard server private key |

## Operating

```bash
journalctl -u payguard-daemon -f          # JSON log lines
systemctl restart payguard-daemon          # peers stay in wg0; the daemon picks them up again
wg show wg0                                # peers and transfer counters
curl -s https://YOUR_SERVER_IP_WITH_DASHES.sslip.io/v1/info   # sslip.io: 1-2-3-4.sslip.io resolves to 1.2.3.4
```

To close a channel by hand (for example, if the daemon is down close to an expiry), use the backup receipt:

```bash
R=/var/lib/payguard/receipts/<channelId>.json   # copy it to your machine first
cast send 0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6 "close(uint256,uint256,bytes)" \
  "$(jq -r .channelId $R)" "$(jq -r .cumulativeAmount $R)" "$(jq -r .signature $R)" \
  --account node --legacy --rpc-url https://rpc-test.qday.info
```

## Troubleshooting: the tunnel is up but nothing gets out

`payguard connect` checks the exit right after the first receipt. If it prints `exit IPv4 unreachable`,
run this on the Mac, with the node's WireGuard public key from its pin file:

```bash
SERVER_KEY=<node WireGuard public key> scripts/diag-exit.sh root@YOUR_SERVER_IP
```

The script needs no channel and moves no money:
- it adds a temporary WireGuard peer on the server by hand (over one SSH connection);
- it routes only 10.8.0.1 and 1.1.1.1 through that peer, so other VPNs and DNS cannot interfere;
- it traces the server's forward chain;
- it removes everything at the end, also on Ctrl+C or failure.

The daemon leaves peers it does not know alone until its next restart.

If the split test passes, run the same check with the client's exact tunnel shape:

```bash
SERVER_KEY=<node WireGuard public key> scripts/diag-exit.sh --full root@YOUR_SERVER_IP
```

`--full` routes everything (IPv6 included) into the tunnel and sets DNS to 1.1.1.1, like
`payguard connect`. It then reports routing, DNS, name lookups through the system resolver and the
IPv6 block separately. Both modes call curl with `--noproxy '*'`, so a local HTTP(S) proxy from the
environment (for example a DPI-bypass tool) does not distort the result.

The split test ends with one of these results:
- **the node forwards correctly:** the problem is on the Mac. Disconnect other VPNs (Tailscale, Proton VPN;
  check with `scutil --nc list`) and connect again.
- **nothing gets out of the node:** the trace output shows which forward rule dropped the packets, and
  whether `define WAN` matches the default route's interface.
- **the tunnel itself does not work:** WireGuard does not reach the node at all (endpoint, port 51820, key).
