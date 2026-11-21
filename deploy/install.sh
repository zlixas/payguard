#!/usr/bin/env bash
# PayGuard VPN node installer for Debian 12. Run as root on the server, from the copied repository:
#
#   bash /opt/payguard/app/deploy/install.sh --node-address 0x... --sweep-to 0x...
#
# Before running it, copy the app to /opt/payguard/app and the node keystore to
# /etc/payguard/node.keystore.json (see docs/DEPLOY.md). Safe to re-run: it upgrades the app and
# keeps the WireGuard key, the config, the keystore password and the database.
set -euo pipefail

APP=/opt/payguard/app
ETC=/etc/payguard
NODE_VERSION=26.13.0
# sha256 of node-v26.13.0-linux-<arch>.tar.xz, from https://nodejs.org/dist/v26.13.0/SHASUMS256.txt
NODE_SHA256_X64=d28a96af6c38596f6d9d97c0ee531c13d238d757742387d1928de822d959e997
NODE_SHA256_ARM64=406fe3fbde1c054adff8b297c16fdb5af6659db327c1ac8acd46b56ef1af9a92
PNPM_VERSION=10.34.9
WG_PORT=51820

NODE_ADDRESS=""
SWEEP_TO=""
PUBLIC_IP=""
ASSUME_YES=0

usage() {
  cat <<EOF
usage: install.sh --node-address 0x... --sweep-to 0x... [--public-ip A.B.C.D] [--yes]

  --node-address  address the node keystore must unlock (the channels' provider)
  --sweep-to      cold wallet that receives swept earnings
  --public-ip     address clients connect to (default: the default route's source address)
  --yes           apply the firewall without waiting for a second SSH login to confirm it
EOF
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --node-address) NODE_ADDRESS="${2:-}"; shift 2 ;;
    --sweep-to) SWEEP_TO="${2:-}"; shift 2 ;;
    --public-ip) PUBLIC_IP="${2:-}"; shift 2 ;;
    --yes) ASSUME_YES=1; shift ;;
    *) usage ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nerror: %s\n' "$*" >&2; exit 1; }

# render <template> <dest> <mode>: fill @PLACEHOLDERS@ and install the result
render() {
  local tmp
  tmp="$(mktemp)"
  sed -e "s|@WAN_IF@|${WAN_IF}|g" -e "s|@WG_PORT@|${WG_PORT}|g" -e "s|@HOST@|${HOST}|g" \
    -e "s|@PEER_KBYTES@|${PEER_KBYTES}|g" -e "s|@PEER_BURST_KBYTES@|${PEER_BURST_KBYTES}|g" "$1" > "$tmp"
  install -m "$3" "$tmp" "$2"
  rm -f "$tmp"
}

# ---------------------------------------------------------------- preflight

[[ $EUID -eq 0 ]] || die "run as root"
# shellcheck source=/dev/null
. /etc/os-release
[[ "${ID:-}" == debian && "${VERSION_ID:-}" == 12 ]] || die "this installer supports Debian 12 only"
case "$(uname -m)" in
  x86_64) NODE_ARCH=x64; NODE_SHA256=$NODE_SHA256_X64 ;;
  aarch64) NODE_ARCH=arm64; NODE_SHA256=$NODE_SHA256_ARM64 ;;
  *) die "unsupported CPU $(uname -m)" ;;
esac
[[ "$NODE_ADDRESS" =~ ^0x[0-9a-fA-F]{40}$ ]] || usage
[[ "$SWEEP_TO" =~ ^0x[0-9a-fA-F]{40}$ ]] || usage
[[ "${NODE_ADDRESS,,}" != "${SWEEP_TO,,}" ]] || die "--sweep-to must be the cold wallet, not the node itself"
[[ -f "$APP/packages/daemon/src/main.ts" ]] || die "app not found in $APP; copy it first (docs/DEPLOY.md)"
[[ -f "$ETC/node.keystore.json" ]] || die "node keystore not found at $ETC/node.keystore.json; copy it first"

WAN_IF="$(ip -4 route show default | awk '{print $5; exit}')"
[[ -n "$WAN_IF" ]] || die "no default route"
if [[ -z "$PUBLIC_IP" ]]; then
  PUBLIC_IP="$(ip -4 -o addr show dev "$WAN_IF" scope global | awk '{split($4, a, "/"); print a[1]; exit}')"
fi
[[ "$PUBLIC_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not determine the public IPv4 address; pass --public-ip"
HOST="${PUBLIC_IP//./-}.sslip.io"

say "Installing PayGuard for $HOST (interface $WAN_IF, node $NODE_ADDRESS)"

# ---------------------------------------------------------------- packages

say "Debian packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q --no-install-recommends \
  wireguard-tools nftables caddy curl ca-certificates xz-utils unattended-upgrades libatomic1 netbase
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF

say "Node.js $NODE_VERSION (checksum pinned in this script)"
if [[ "$(/usr/local/bin/node --version 2>/dev/null || true)" != "v$NODE_VERSION" ]]; then
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/node.tar.xz" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
  echo "$NODE_SHA256  $tmp/node.tar.xz" | sha256sum -c --quiet - || die "Node.js download does not match the pinned checksum"
  rm -rf /usr/local/lib/nodejs
  mkdir -p /usr/local/lib/nodejs
  tar -xJf "$tmp/node.tar.xz" -C /usr/local/lib/nodejs --strip-components=1 --no-same-owner
  ln -sf /usr/local/lib/nodejs/bin/node /usr/local/bin/node
  rm -rf "$tmp"
fi
export PATH="/usr/local/lib/nodejs/bin:$PATH"
if [[ "$(pnpm --version 2>/dev/null || true)" != "$PNPM_VERSION" ]]; then
  npm install -g --no-fund --no-audit "pnpm@$PNPM_VERSION"
fi

# ---------------------------------------------------------------- system settings

say "IPv4 forwarding, LLMNR off"
echo "net.ipv4.ip_forward = 1" > /etc/sysctl.d/90-payguard.conf
sysctl -q --system
mkdir -p /etc/systemd/resolved.conf.d
printf '[Resolve]\nLLMNR=no\nMulticastDNS=no\n' > /etc/systemd/resolved.conf.d/10-payguard.conf
if systemctl is-active -q systemd-resolved; then systemctl restart systemd-resolved; fi

# ---------------------------------------------------------------- app

say "App dependencies (lockfile only, no dev dependencies)"
chown -R root:root "$APP"
chmod -R go-w "$APP"
(cd "$APP" && pnpm install --frozen-lockfile --prod --config.confirmModulesPurge=false)

say "Service user and files"
id payguard >/dev/null 2>&1 || useradd --system --home-dir /var/lib/payguard --no-create-home --shell /usr/sbin/nologin payguard
install -d -m 0750 -o root -g payguard "$ETC"
chown payguard:payguard "$ETC/node.keystore.json"
chmod 0400 "$ETC/node.keystore.json"

CRED="$ETC/node-keystore-password.cred"
if [[ ! -f "$CRED" ]]; then
  say "Node keystore password (stored encrypted with systemd-creds, never in plain text)"
  read -rsp "Password for $ETC/node.keystore.json: " PASSWORD
  echo
  unlocked="$(printf '%s' "$PASSWORD" | node "$APP/packages/daemon/src/cli.ts" keystore-address "$ETC/node.keystore.json")" \
    || die "could not unlock the keystore"
  [[ "${unlocked,,}" == "${NODE_ADDRESS,,}" ]] || die "keystore unlocks $unlocked, expected $NODE_ADDRESS"
  printf '%s' "$PASSWORD" | systemd-creds encrypt --name=node-keystore-password - "$CRED"
  unset PASSWORD
  chmod 0600 "$CRED"
  echo "keystore unlocks $unlocked"
fi

if [[ ! -f "$ETC/daemon.json" ]]; then
  say "Config $ETC/daemon.json (from config.example.json)"
  node -e '
    const fs = require("node:fs");
    const [example, sweepTo, endpoint, dest] = process.argv.slice(1);
    const c = JSON.parse(fs.readFileSync(example, "utf8"));
    c.sweepTo = sweepTo;
    c.wgEndpoint = endpoint;
    fs.writeFileSync(dest, JSON.stringify(c, null, 2) + "\n");
  ' "$APP/packages/daemon/config.example.json" "$SWEEP_TO" "$PUBLIC_IP:$WG_PORT" "$ETC/daemon.json"
fi
# Configs from an older installer get the new fields (and nothing else changes).
node "$APP/packages/daemon/src/cli.ts" migrate-config "$ETC/daemon.json"
chown root:payguard "$ETC/daemon.json"
chmod 0640 "$ETC/daemon.json"
node "$APP/packages/daemon/src/cli.ts" check-config "$ETC/daemon.json"

# The firewall polices each peer at the rate the daemon advertises in /v1/info.
PEER_RATE="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).peerRateBytesPerSec)' "$ETC/daemon.json")"
[[ "$PEER_RATE" =~ ^[0-9]+$ ]] || die "peerRateBytesPerSec in $ETC/daemon.json is not a number"
PEER_KBYTES=$((PEER_RATE / 1000))
PEER_BURST_KBYTES=$((PEER_KBYTES / 6 > 256 ? PEER_KBYTES / 6 : 256))

# ---------------------------------------------------------------- WireGuard

say "WireGuard wg0 on udp/$WG_PORT"
install -d -m 0700 /etc/wireguard
if [[ ! -f /etc/wireguard/wg0.key ]]; then
  (umask 077 && wg genkey > /etc/wireguard/wg0.key)
fi
render "$APP/deploy/wg0.conf.in" /etc/wireguard/wg0.conf 0600
systemctl enable -q wg-quick@wg0
systemctl is-active -q wg-quick@wg0 || systemctl start wg-quick@wg0

# ---------------------------------------------------------------- firewall

say "Firewall: only 22/tcp, 443/tcp and $WG_PORT/udp open"
render "$APP/deploy/nftables.conf.in" /etc/nftables.conf.new 0644
nft -c -f /etc/nftables.conf.new
mv /etc/nftables.conf.new /etc/nftables.conf
if [[ $ASSUME_YES -eq 0 ]]; then
  # Dead man's switch: unless confirmed, the rules are dropped again after 3 minutes.
  systemctl stop -q payguard-nft-rollback.timer 2>/dev/null || true
  systemctl reset-failed -q payguard-nft-rollback.timer payguard-nft-rollback.service 2>/dev/null || true
  systemd-run -q --on-active=180 --unit=payguard-nft-rollback /usr/sbin/nft flush ruleset
  nft -f /etc/nftables.conf
  echo "Firewall applied. Open a NEW ssh session to this server now (keep this one open)."
  read -rp "Does the new ssh login work? Type 'yes' to keep the firewall: " answer
  if [[ "$answer" != yes ]]; then
    die "not confirmed: the firewall will be removed within 3 minutes; fix it and run the installer again"
  fi
  systemctl stop -q payguard-nft-rollback.timer
else
  nft -f /etc/nftables.conf
fi
systemctl enable -q nftables

# ---------------------------------------------------------------- services

say "payguard-daemon and Caddy"
install -m 0644 "$APP/deploy/payguard-daemon.service" /etc/systemd/system/payguard-daemon.service
render "$APP/deploy/Caddyfile.in" /etc/caddy/Caddyfile 0644
caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null
systemctl daemon-reload
systemctl enable -q payguard-daemon caddy
systemctl restart payguard-daemon
systemctl reload-or-restart caddy

say "Waiting for https://$HOST/v1/info (the first certificate can take a minute)"
info="$(mktemp)"
for _ in $(seq 1 24); do
  if curl -fsS --max-time 5 "https://$HOST/v1/info" -o "$info" 2>/dev/null; then break; fi
  sleep 5
done
if [[ -s "$info" ]]; then
  cat "$info"
  echo
else
  echo "not reachable yet; check: journalctl -u payguard-daemon -u caddy -n 50"
fi
rm -f "$info"

cat <<EOF

PayGuard node installed.
  API              https://$HOST/v1/info
  WireGuard        $PUBLIC_IP:$WG_PORT  server key $(wg show wg0 public-key)
  Node (provider)  $NODE_ADDRESS
  Earnings sweep   $SWEEP_TO
  Logs             journalctl -u payguard-daemon -f
EOF
