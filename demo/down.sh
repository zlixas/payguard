#!/usr/bin/env bash
# Stops the demo and deletes its volumes (keys and state of the run).
set -euo pipefail
MODE="${1:-offline}"
cd "$(dirname "$0")/.."
docker compose -f demo/compose.yaml -f "demo/compose.$MODE.yaml" down -v --remove-orphans
