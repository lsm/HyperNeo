#!/bin/bash
set -euo pipefail
PORT=${1:?usage: phone-join-web.sh <port> <screenshot-dir>}
SHOTS=${2:?pass a screenshot directory}
[ "$PORT" != 8399 ] || { echo "refusing 8399"; exit 1; }
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN; then
  echo "port $PORT is busy"
  exit 1
fi
cd "$(dirname "$0")/../../.."
bash .claude/skills/verify/resource-check.sh
RUN=$(mktemp -d "${TMPDIR:-/tmp}/phone-join-web.XXXXXX")
PID=
cleanup() {
  local status=$?
  trap - EXIT
  if [ -n "$PID" ]; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  shopt -s nullglob
  local logs=("$RUN/"*.log)
  if [ "${#logs[@]}" -gt 0 ] && ! cp "${logs[@]}" "$SHOTS/"; then
    echo "Could not save browser join logs. Run retained at $RUN" >&2
    exit 1
  fi
  rm -rf "$RUN"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$RUN/home" "$RUN/data" "$RUN/tmp" "$SHOTS"
ENV=(env -i HOME="$RUN/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
  TMPDIR="$RUN/tmp" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data")
"${ENV[@]}" bun run packages/cli/main.ts --port "$PORT" --host 127.0.0.1 \
  --db-path "$RUN/data/daemon.db" </dev/null >"$RUN/daemon.log" 2>&1 &
PID=$!
for _ in $(seq 1 30); do
  if curl -fs -o /dev/null "http://127.0.0.1:$PORT/"; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then echo "Browser join daemon stopped before becoming ready" >&2; exit 1; fi
  sleep 1
done
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=browser-join.test \
  -keyout "$RUN/tls.key" -out "$RUN/tls.crt" >"$RUN/openssl.log" 2>&1
PAIR_CODE=$("${ENV[@]}" HYPERNEO_SESSION_DOOR="$RUN/data/session-door.sock" bun packages/cli/main.ts pair --kind human | python3 -c 'import json,sys; print(json.load(sys.stdin)["code"])')
env -i HOME="$RUN/home" TMPDIR="$RUN/tmp" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" \
  PATH="$(dirname "$(command -v node)"):$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin" \
  NODE_PATH="${NODE_PATH:-/opt/homebrew/lib/node_modules/@playwright/cli/node_modules}" \
  VERIFY_BROWSER="${VERIFY_BROWSER:-}" \
  PAIR_CODE="$PAIR_CODE" node .claude/skills/verify/phone-join-web.mjs "$PORT" "$RUN" "$SHOTS"
