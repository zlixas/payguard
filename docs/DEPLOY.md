# Deploying a PayGuard node

The installer, [`deploy/install.sh`](../deploy/install.sh), sets up a Debian 12 server as a PayGuard VPN node in one run. It is safe to re-run; to upgrade, repeat steps 1 and 3.

What the installer does:
- installs the packages (`wireguard-tools`, `nftables`, `caddy`, unattended upgrades);
- installs Node.js, with its checksum pinned in the script;
- enables IPv4 forwarding and turns off LLMNR and mDNS;
- creates the `wg0` interface;
- installs the firewall (template: [`deploy/nftables.conf.in`](../deploy/nftables.conf.in));
- sets up Caddy with Let's Encrypt over TLS-ALPN-01, on `<ip-with-dashes>.sslip.io`;
- installs the `payguard-daemon` systemd service, which runs unprivileged with only `CAP_NET_ADMIN`.

The firewall:
- leaves only 22/tcp, 443/tcp and 51820/udp open;
- polices each peer to 10 Mbit/s;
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
SERVER=root@188.240.81.16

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
  --node-address 0x7343B9755cCa156AE47081ef701122cd07acaC7B \
  --sweep-to 0x1CDf3FEF634C1c1607d8B7Fd7C373DA8Ef1EC236'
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
curl -s https://188-240-81-16.sslip.io/v1/info
```

To close a channel by hand (for example, if the daemon is down close to an expiry), use the backup receipt:

```bash
R=/var/lib/payguard/receipts/<channelId>.json   # copy it to your machine first
cast send 0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6 "close(uint256,uint256,bytes)" \
  "$(jq -r .channelId $R)" "$(jq -r .cumulativeAmount $R)" "$(jq -r .signature $R)" \
  --account node --legacy --rpc-url https://rpc-test.qday.info
```

## Troubleshooting: the tunnel is up but nothing gets out

`payguard connect` checks the exit right after the first receipt. If it prints `exit IPv4 unreachable`, run
this split-tunnel test. It needs no channel and moves no money: it adds a temporary peer by hand, and the
daemon leaves peers it does not know alone until its next restart.

It tells the two possible culprits apart:
- the server's forwarding and NAT;
- something on the Mac (another VPN, DNS) fighting over the full tunnel.

On the Mac (WireGuard tools from `brew install wireguard-tools`):

```bash
mkdir -p ~/.payguard/diag && cd ~/.payguard/diag && umask 077
wg genkey | tee key | wg pubkey > key.pub && cat key.pub        # copy this public key
printf '[Interface]\nPrivateKey = %s\nAddress = 10.8.0.250/32\n\n[Peer]\nPublicKey = b7uGf7n6BXnDl1A8we6/Q7xPjl7hpnr82owCVTD+aCk=\nEndpoint = 188.240.81.16:51820\nAllowedIPs = 10.8.0.1/32, 1.1.1.1/32\nPersistentKeepalive = 25\n' "$(cat key)" > pgdiag.conf
```

Only 10.8.0.1 and 1.1.1.1 are routed into this tunnel, so other VPNs and DNS cannot interfere.

On the server:

```bash
PUB=<the public key from the Mac>
wg set wg0 peer "$PUB" allowed-ips 10.8.0.250/32
nft insert rule inet filter forward iifname "wg0" meta nftrace set 1
timeout 60 nft monitor trace > /root/pg-trace.txt &
```

On the Mac, within that minute:

```bash
sudo wg-quick up ~/.payguard/diag/pgdiag.conf
curl -s -m 5 http://10.8.0.1:7001/v1/info; echo                 # the tunnel: a JSON "no such endpoint" error
curl -s -m 8 https://1.1.1.1/cdn-cgi/trace | grep '^ip='         # the exit: expect ip=188.240.81.16
sudo wg-quick down ~/.payguard/diag/pgdiag.conf
```

On the server, read the results and clean up:

```bash
wg show wg0 transfer
grep -E 'verdict|policy' /root/pg-trace.txt | sort | uniq -c | head -30
grep '^define WAN' /etc/nftables.conf; ip -4 route show default
wg set wg0 peer "$PUB" remove; nft -f /etc/nftables.conf      # removes the peer and the trace rule
```

How to read the results:
- **`ip=188.240.81.16`:** the node forwards correctly, so the problem is on the Mac. Disconnect other VPNs
  (Tailscale, Proton VPN; check with `scutil --nc list`) and connect again.
- **The second curl times out:** the trace shows which forward rule dropped the packets. Also check that
  `define WAN` names the interface of the default route.
