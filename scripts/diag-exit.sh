#!/usr/bin/env bash
# Split-tunnel exit test for a PayGuard node. Run it on the Mac:
#
#   SERVER_KEY=<node WireGuard public key> scripts/diag-exit.sh [--full] root@YOUR_SERVER_IP
#
# SERVER_KEY is the node's pinned WireGuard key (the wgPublicKey in its pin file). The script
# refuses to run if the key on the server differs from it.
#
# Default (split): only 10.8.0.1 and 1.1.1.1 go through the test tunnel, so other VPNs and DNS
# cannot interfere; this tests the server. --full uses the same tunnel as `payguard connect`
# (everything incl. IPv6, DNS 1.1.1.1) and tests routing, DNS and IPv6 on the Mac separately.
#
# Opens no channel and moves no money. It adds a temporary WireGuard peer on the server by hand,
# routes only 10.8.0.1 and 1.1.1.1 through it (so other VPNs and DNS cannot interfere), traces the
# server's forward chain for that peer only, and removes everything again at the end (peer, trace
# rules, trace file), also on Ctrl+C or failure.
# It tells apart "the server does not forward/NAT" from "something on the Mac breaks the full tunnel".
set -euo pipefail

FULL=0
SERVER=
for arg in "$@"; do
  case "$arg" in
    --full) FULL=1 ;;
    *) SERVER="$arg" ;;
  esac
done
if [[ -z "$SERVER" ]]; then
  echo "usage: SERVER_KEY=<node WireGuard public key> $0 [--full] root@YOUR_SERVER_IP" >&2
  exit 2
fi
HOST="${SERVER#*@}"
SERVER_KEY="${SERVER_KEY:-}" # the node's pinned WireGuard key; there is no built-in default
if [[ ! "$SERVER_KEY" =~ ^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$ ]]; then
  echo "SERVER_KEY must be the node's WireGuard public key (44 characters of base64)" >&2
  exit 2
fi
PORT=51820
TEST_IP=10.8.0.250
DIR="$HOME/.payguard/diag"
CONF="$DIR/pgdiag.conf"
SOCK="$DIR/ssh-%C"
# Private, randomly named trace file on the server; deleted in cleanup.
TRACE="/root/pg-trace-$(openssl rand -hex 8).txt"
TRACE_PID="${TRACE%.txt}.pid"

if ! command -v wg >/dev/null || ! command -v wg-quick >/dev/null; then
  echo "WireGuard tools missing: brew install wireguard-tools" >&2
  exit 1
fi

# Ask for the Mac password before touching the server, so a typo cannot leave the test half done.
echo "==> Mac: sudo is needed for wg-quick (your Mac login password)"
sudo -v

mkdir -p "$DIR"
chmod 700 "$DIR"
umask 077

# One SSH connection for all steps: the password (if any) is asked once.
remote() { ssh -o ControlMaster=auto -o ControlPath="$SOCK" -o ControlPersist=180 "$SERVER" "$@"; }

KEY="$(wg genkey)"
PUB="$(printf '%s' "$KEY" | wg pubkey)"
if [[ $FULL -eq 1 ]]; then
  # The same shape as packages/client/src/wireguard.ts renderConfig().
  printf '[Interface]\nPrivateKey = %s\nAddress = %s/32, fd70:6775:6172:64::0:fa/128\nDNS = 1.1.1.1, 1.0.0.1\nMTU = 1420\n\n[Peer]\nPublicKey = %s\nEndpoint = %s:%s\nAllowedIPs = 0.0.0.0/0, ::/0\nPersistentKeepalive = 25\n' \
    "$KEY" "$TEST_IP" "$SERVER_KEY" "$HOST" "$PORT" > "$CONF"
else
  printf '[Interface]\nPrivateKey = %s\nAddress = %s/32\n\n[Peer]\nPublicKey = %s\nEndpoint = %s:%s\nAllowedIPs = 10.8.0.1/32, 1.1.1.1/32\nPersistentKeepalive = 25\n' \
    "$KEY" "$TEST_IP" "$SERVER_KEY" "$HOST" "$PORT" > "$CONF"
fi
unset KEY

SERVER_TOUCHED=0
cleanup() {
  sudo wg-quick down "$CONF" >/dev/null 2>&1 || true
  rm -f "$CONF"
  if [[ $SERVER_TOUCHED -eq 1 ]]; then
    remote "wg set wg0 peer '$PUB' remove 2>/dev/null; [ -f '$TRACE_PID' ] && kill \$(cat '$TRACE_PID') 2>/dev/null; rm -f '$TRACE' '$TRACE_PID'; nft -f /etc/nftables.conf" \
      || echo "warning: server cleanup failed; on the server run: wg set wg0 peer $PUB remove; rm -f $TRACE $TRACE_PID; nft -f /etc/nftables.conf" >&2
  fi
  ssh -o ControlPath="$SOCK" -O exit "$SERVER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "==> server ($SERVER): temporary peer $TEST_IP and a packet trace"
SERVER_TOUCHED=1
remote "set -e
  [ \"\$(wg show wg0 public-key)\" = '$SERVER_KEY' ] || { echo 'the server WireGuard key differs from the pinned one' >&2; exit 1; }
  wg set wg0 peer '$PUB' allowed-ips $TEST_IP/32
  # Trace only the test peer's own packets: other users' traffic is never recorded.
  nft insert rule inet filter forward iifname wg0 ip saddr $TEST_IP meta nftrace set 1
  nft insert rule inet filter forward oifname wg0 ip daddr $TEST_IP meta nftrace set 1
  (umask 077 && : > '$TRACE')
  nohup timeout 60 nft monitor trace > '$TRACE' 2>&1 < /dev/null &
  echo \$! > '$TRACE_PID'"

echo "==> Mac: test tunnel up"
if ! UP_LOG="$(sudo wg-quick up "$CONF" 2>&1)"; then
  echo "$UP_LOG" >&2
  echo "RESULT: wg-quick up failed on the Mac (see above); nothing was tested." >&2
  exit 1
fi
grep -E 'Interface for' <<<"$UP_LOG" || true
sleep 2

echo "==> tests"
# --noproxy: measure the tunnel itself, not a local HTTP(S) proxy from the environment.
c() { curl --noproxy '*' -s "$@"; }
TUNNEL="$(c -m 5 http://10.8.0.1:7001/v1/info || true)"
EXIT_IP="$(c -m 8 https://1.1.1.1/cdn-cgi/trace | sed -n 's/^ip=//p' || true)"
echo "  10.8.0.1 through the tunnel: ${TUNNEL:-no answer}"
echo "  exit IP for 1.1.1.1:        ${EXIT_IP:-no answer}"
if [[ $FULL -eq 1 ]]; then
  DNS_DIRECT="$(dig +short +time=3 +tries=1 @1.1.1.1 example.com A | head -1 || true)"
  NAMED_EXIT="$(c -m 8 https://cloudflare.com/cdn-cgi/trace | sed -n 's/^ip=//p' || true)"
  V6="$(c -6 -m 6 'https://[2606:4700:4700::1111]/cdn-cgi/trace' | sed -n 's/^ip=//p' || true)"
  echo "  DNS query to 1.1.1.1:        ${DNS_DIRECT:-no answer}"
  echo "  exit IP by name (system DNS): ${NAMED_EXIT:-no answer}"
  echo "  IPv6:                        ${V6:-blocked}"
  echo "  route to 1.1.1.1:           $(route -n get 1.1.1.1 2>/dev/null | awk '/interface:/{print $2}')"
  echo "  route to the node:          $(route -n get "$HOST" 2>/dev/null | awk '/interface:/{print $2}')"
  echo "  system DNS servers:         $(scutil --dns | awk '/nameserver\[[0-9]\]/{print $3}' | sort -u | tr '\n' ' ')"
  echo "  other VPNs connected:       $(scutil --nc list | grep -c '(Connected)')"
fi
sudo wg-quick down "$CONF" >/dev/null 2>&1 || true
sleep 1

echo "==> server: what it saw"
remote "echo '-- this peer (public key, received, sent):'
  wg show wg0 transfer | grep -F '$PUB' || echo 'no traffic from the test peer'
  echo '-- forward chain verdicts:'
  grep -oE 'verdict [a-z]+|policy [a-z]+' '$TRACE' | sort | uniq -c || true
  echo '-- rules that dropped packets:'
  grep -E 'rule .*drop' '$TRACE' | sed -E 's/^trace id [0-9a-f]+ //' | sort | uniq -c | head -10 || true
  echo '-- WAN interface in the firewall vs the default route:'
  grep '^define WAN' /etc/nftables.conf; ip -4 route show default"

echo
if [[ $FULL -eq 1 && "$EXIT_IP" == "$HOST" ]]; then
  if [[ -n "${V6:-}" ]]; then
    echo "RESULT: IPv6 LEAKS around the full tunnel (seen as $V6)."
  elif [[ -z "${DNS_DIRECT:-}" ]]; then
    echo "RESULT: routing works, but DNS to 1.1.1.1 through the tunnel does not answer."
  elif [[ "${NAMED_EXIT:-}" != "$HOST" ]]; then
    echo "RESULT: routing and DNS work, but name lookups through the system resolver do not (exit by name: ${NAMED_EXIT:-none})."
    echo "        Something on the Mac (a DNS filter, proxy or other VPN) handles system DNS."
  else
    echo "RESULT: the full tunnel works: routing, DNS and the IPv6 block are all fine. payguard connect should work now."
  fi
elif [[ "$EXIT_IP" != "$HOST" && -z "$TUNNEL" && "$EXIT_IP" != "" ]]; then
  echo "RESULT: the test tunnel was not carrying traffic (1.1.1.1 left from $EXIT_IP, 10.8.0.1 silent)."
  echo "        Check the wg-quick output above and run again."
elif [[ -z "$TUNNEL" ]]; then
  echo "RESULT: the tunnel itself does not work (10.8.0.1 did not answer)."
elif [[ "$EXIT_IP" == "$HOST" ]]; then
  echo "RESULT: the node forwards correctly (exit $EXIT_IP). The problem is on the Mac:"
  echo "        disconnect other VPNs (scutil --nc list: Tailscale, Proton VPN) and connect again."
elif [[ -n "$EXIT_IP" ]]; then
  echo "RESULT: traffic to 1.1.1.1 left from $EXIT_IP, not the node: something on the Mac routes it elsewhere."
else
  echo "RESULT: the tunnel works but nothing gets out of the node: the server drops forwarded traffic"
  echo "        or does not NAT it. The trace above shows the verdicts."
fi
