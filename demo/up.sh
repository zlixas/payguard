#!/usr/bin/env bash
# Starts the PayGuard demo:   demo/up.sh offline   (anvil + mock tUSD8, no real transactions)
#                             demo/up.sh testnet   (QDay Aevum Testnet; asks before starting)
# Options: --wait  start the node and the panel first; the agents start when you press Enter
#          --yes   (testnet) skip the confirmation
# Then open http://127.0.0.1:8080. Stop with: demo/down.sh
set -euo pipefail
MODE="${1:-}"
if [[ "$MODE" != offline && "$MODE" != testnet ]]; then
  echo "usage: demo/up.sh offline|testnet [--wait] [--yes]" >&2
  exit 2
fi
shift
YES=0
WAIT=0
for arg in "$@"; do
  case "$arg" in
    --yes) YES=1 ;;
    --wait) WAIT=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
cd "$(dirname "$0")/.."
COMPOSE=(docker compose -f demo/compose.yaml -f "demo/compose.$MODE.yaml")

docker info >/dev/null 2>&1 || { echo "Docker is not running (colima start?)" >&2; exit 1; }
[[ -d contracts/lib/openzeppelin-contracts/contracts ]] || { echo "contracts/lib is empty: git submodule update --init" >&2; exit 1; }

PANEL_PORT="${PANEL_PORT:-8080}"
export PANEL_PORT
if lsof -nP -iTCP:"$PANEL_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "port $PANEL_PORT is in use; run with another one, e.g.: PANEL_PORT=8088 demo/up.sh $MODE" >&2
  exit 1
fi

if [[ "$MODE" == testnet ]]; then
  export DEMO_NODE_ADDRESS="${DEMO_NODE_ADDRESS:-0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84}"
  for f in demo/secrets/demo-node.pass demo/.wallets/addresses.json "$HOME/.foundry/keystores/demo-node"; do
    [[ -s "$f" ]] || { echo "missing $f (see docs/DEMO.md: Testnet mode)" >&2; exit 1; }
  done
  [[ "$(ls demo/.wallets/agent-*.json demo/secrets/agent-*.pass 2>/dev/null | wc -l)" -ge 20 ]] || { echo "no agent wallets: node packages/demo/src/wallets.ts" >&2; exit 1; }
  echo "This run sends REAL transactions on QDay Aevum Testnet:"
  echo "  - each of the 10 agents opens a channel (1 transaction each, from its own funded wallet);"
  echo "  - the demo node $DEMO_NODE_ADDRESS closes them (1 transaction each)."
  echo "Funding is separate and already done (node packages/demo/src/fund.ts)."
  if [[ "$YES" != 1 ]]; then
    read -rp 'Start? Type "yes": ' answer
    [[ "$answer" == yes ]] || { echo "Nothing started."; exit 0; }
  fi
fi

echo "==> building payguard-demo:local"
docker build -q -t payguard-demo:local -f demo/Dockerfile . >/dev/null

echo "==> fresh start (the shared volume holds this run's keys and addresses only)"
"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true

if [[ "$WAIT" == 1 ]]; then
  echo "==> starting the chain, the node and the panel ($MODE); agents wait for you"
  BASE=($("${COMPOSE[@]}" config --services | grep -v '^agent-'))
  "${COMPOSE[@]}" up -d "${BASE[@]}"
  printf "==> waiting for the node"
  until [[ "$("${COMPOSE[@]}" ps --format '{{.Health}}' provider 2>/dev/null)" == healthy ]]; do
    if [[ "$("${COMPOSE[@]}" ps -a --format '{{.State}}' provider 2>/dev/null)" == exited ]]; then
      echo; echo "the node stopped; see: ${COMPOSE[*]} logs provider" >&2; exit 1
    fi
    printf "."; sleep 2
  done
  until curl -fsS --noproxy '*' -m 3 "http://127.0.0.1:$PANEL_PORT/api/snapshot" 2>/dev/null | grep -q '"address":"0x'; do printf "."; sleep 1; done
  echo
  echo
  echo "panel is ready: http://127.0.0.1:$PANEL_PORT"
  read -rp "Press Enter to start the agents... " _
  # Only the agents: a plain `up` would re-run the one-shot setup, which rewrites this run's deployment
  # and report token under the node and the panel that are already running.
  AGENTS=($("${COMPOSE[@]}" config --services | grep '^agent-'))
  echo "==> starting the agents"
  "${COMPOSE[@]}" up -d --no-deps "${AGENTS[@]}"
else
  echo "==> starting ($MODE)"
  "${COMPOSE[@]}" up -d
fi
echo
echo "panel:   http://127.0.0.1:$PANEL_PORT"
echo "logs:    ${COMPOSE[*]} logs -f provider agent-1 agent-8"
echo "stop:    demo/down.sh $MODE"
