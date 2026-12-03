#!/usr/bin/env bash
# Starts the PayGuard demo:   demo/up.sh offline   (anvil + mock tUSD8, no real transactions)
#                             demo/up.sh testnet   (QDay Aevum Testnet; asks before any transaction)
# Then open http://127.0.0.1:8080. Stop with: demo/down.sh
set -euo pipefail
MODE="${1:-}"
if [[ "$MODE" != offline && "$MODE" != testnet ]]; then
  echo "usage: demo/up.sh offline|testnet" >&2
  exit 2
fi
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

echo "==> building payguard-demo:local"
docker build -q -t payguard-demo:local -f demo/Dockerfile . >/dev/null

echo "==> fresh start (the shared volume holds this run's keys and addresses only)"
"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true

echo "==> starting ($MODE)"
"${COMPOSE[@]}" up -d
echo
echo "panel:   http://127.0.0.1:$PANEL_PORT"
echo "logs:    ${COMPOSE[*]} logs -f provider agent-1 agent-8"
echo "stop:    demo/down.sh $MODE"
