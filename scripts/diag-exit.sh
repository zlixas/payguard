#!/usr/bin/env bash
# Split-tunnel exit test for a PayGuard node. Run it on the Mac:
#
#   scripts/diag-exit.sh [root@188.240.81.16]
#
# Opens no channel and moves no money. It adds a temporary WireGuard peer on the server by hand,
# routes only 10.8.0.1 and 1.1.1.1 through it (so other VPNs and DNS cannot interfere), traces the
# server's forward chain for that peer only, and removes everything again at the end (peer, trace
# rules, trace file), also on Ctrl+C or failure.
# It tells apart "the server does not forward/NAT" from "something on the Mac breaks the full tunnel".
set -euo pipefail

SERVER="${1:-root@188.240.81.16}"
HOST="${SERVER#*@}"
SERVER_KEY="b7uGf7n6BXnDl1A8we6/Q7xPjl7hpnr82owCVTD+aCk=" # pinned, see README: Public node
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
printf '[Interface]\nPrivateKey = %s\nAddress = %s/32\n\n[Peer]\nPublicKey = %s\nEndpoint = %s:%s\nAllowedIPs = 10.8.0.1/32, 1.1.1.1/32\nPersistentKeepalive = 25\n' \
  "$KEY" "$TEST_IP" "$SERVER_KEY" "$HOST" "$PORT" > "$CONF"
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
TUNNEL="$(curl -s -m 5 http://10.8.0.1:7001/v1/info || true)"
EXIT_IP="$(curl -s -m 8 https://1.1.1.1/cdn-cgi/trace | sed -n 's/^ip=//p' || true)"
echo "  10.8.0.1 through the tunnel: ${TUNNEL:-no answer}"
echo "  exit IP for 1.1.1.1:        ${EXIT_IP:-no answer}"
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
if [[ "$EXIT_IP" != "$HOST" && -z "$TUNNEL" && "$EXIT_IP" != "" ]]; then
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
