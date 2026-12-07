#!/usr/bin/env bash
# The demo node: the real payguard daemon with wg0, the production firewall template and NAT, inside
# one container (NET_ADMIN only). Kernel WireGuard when the Docker VM has it, wireguard-go otherwise.
set -euo pipefail

STATE=/state
SHARED=/shared
KEYSTORE="${NODE_KEYSTORE:-$SHARED/keys/node.json}"
PASSWORD_FILE="${NODE_PASSWORD_FILE:-$SHARED/keys/password}"
mkdir -p "$STATE/data"

echo "[provider] waiting for the deployment"
until [[ -s "$SHARED/deployment.json" ]]; do sleep 0.5; done

# ---------------------------------------------------------------- WireGuard
[[ -f "$STATE/wg0.key" ]] || (umask 077 && wg genkey > "$STATE/wg0.key")
ip link del wg0 2>/dev/null || true
if ip link add wg0 type wireguard 2>/dev/null; then
  echo "[provider] kernel WireGuard"
else
  echo "[provider] no kernel WireGuard in this Docker VM: starting wireguard-go (userspace)"
  wireguard-go wg0
fi
wg set wg0 listen-port 51820 private-key "$STATE/wg0.key"
ip addr add 10.8.0.1/16 dev wg0
ip link set wg0 mtu 1420 up
WG_PUBLIC_KEY="$(wg show wg0 public-key)"

# ---------------------------------------------------------------- firewall: the production template
WAN_IF="$(ip -4 route show default | awk '{print $5; exit}')"
PEER_KBYTES=1250
# In a container the template must not `flush ruleset`: that would also delete Docker's own NAT rules
# for its embedded DNS (127.0.0.11), and the node could no longer resolve the RPC's name. So the demo
# loads the same rules into tables of its own and leaves Docker's alone.
sed -e "s|@WAN_IF@|$WAN_IF|g" -e "s|@WG_PORT@|51820|g" \
    -e "s|@PEER_KBYTES@|$PEER_KBYTES|g" -e "s|@PEER_BURST_KBYTES@|256|g" \
    -e '/^flush ruleset/d' -e 's/^table inet filter/table inet payguard/' -e 's/^table ip nat/table ip payguard_nat/' \
    /app/deploy/nftables.conf.in > "$STATE/nftables.conf"
nft delete table inet payguard 2>/dev/null || true
nft delete table ip payguard_nat 2>/dev/null || true
nft -f "$STATE/nftables.conf"
# Demo only: on a server Caddy serves the API on 443; here agents call port 7000 on the compose network.
nft insert rule inet payguard input iifname "$WAN_IF" tcp dport 7000 accept
echo "[provider] firewall loaded (WAN $WAN_IF, ${PEER_KBYTES} kbytes/s per peer)"

# ---------------------------------------------------------------- config, pin, daemon
node /app/packages/demo/src/provider-config.ts "$WG_PUBLIC_KEY" "$KEYSTORE" "$PASSWORD_FILE"
exec node /app/packages/daemon/src/main.ts "$STATE/daemon.json"
