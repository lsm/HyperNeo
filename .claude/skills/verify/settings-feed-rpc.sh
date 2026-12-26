#!/bin/bash
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PORT=${1:?usage: with-run.sh settings-feed-rpc.sh <port> <evidence-file>}
OUT=${2:?usage: with-run.sh settings-feed-rpc.sh <port> <evidence-file>}
"$HERE/launch.sh" "$PORT" "$RUN"
mkdir -p "$RUN/workspace"
VERIFY_PORT="$PORT" HYPERNEO_DATA_DIR="$RUN/data" \
  bun "$HERE/settings-feed-rpc.ts" "$OUT" "$(cd "$RUN/workspace" && pwd -P)"
