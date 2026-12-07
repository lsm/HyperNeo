#!/bin/bash
# Approve a joining browser from the web: the grouped card on a paired browser
# and the /join/approve link, each with typed code and time left, on an isolated
# CLI daemon. Build the web bundle first. Cookies and tokens are never echoed.
# Usage: join-approve-web.sh <port> [screenshot-dir]   (never 8399).
set -euo pipefail
PORT=${1:?usage: join-approve-web.sh <port> [screenshot-dir]}
SHOTS=${2:-}
[ "$PORT" = 8399 ] && { echo "refusing 8399"; exit 1; }
lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && { echo "port $PORT is busy"; exit 1; }
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
RUN=$(mktemp -d "${TMPDIR:-/tmp}/join-approve-web.XXXXXX")
mkdir -p "$RUN/home" "$RUN/data"
ENV=(env -i HOME="$RUN/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
  TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data")
BASE="http://127.0.0.1:$PORT"
PID=
cd "$ROOT"
cleanup() { [ -n "$PID" ] && kill "$PID" 2>/dev/null; wait 2>/dev/null; rm -rf "$RUN"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${ENV[@]}" bun run packages/cli/main.ts --port "$PORT" --host 127.0.0.1 \
  --db-path "$RUN/data/daemon.db" < /dev/null > "$RUN/daemon.log" 2>&1 &
PID=$!
for _ in $(seq 1 120); do curl -fs -o /dev/null "$BASE/" && break; sleep 1; done

TOKEN=$(cat "$RUN/data/setup-token")
curl -s -D "$RUN/headers" -o /dev/null -X POST "$BASE/setup" \
  -H 'content-type: application/json' -H "origin: $BASE" -d "{\"token\":\"$TOKEN\"}"
sed -n 's/^set-cookie: hyperneo_device=\([^;]*\).*/\1/Ip' "$RUN/headers" | tr -d '\r' > "$RUN/owner"
chmod 600 "$RUN/owner"

env -i HOME="$RUN/home" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test \
  PATH="$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin" \
  NODE_PATH="${NODE_PATH:-/opt/homebrew/lib/node_modules/@playwright/cli/node_modules}" \
  VERIFY_BROWSER="${VERIFY_BROWSER:-}" \
  node .claude/skills/verify/join-approve-web.mjs "$PORT" "$RUN/owner" "$SHOTS"
