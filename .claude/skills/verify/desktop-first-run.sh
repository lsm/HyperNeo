#!/bin/bash
set -euo pipefail

DESKTOP=${1:?usage: desktop-first-run.sh <absolute debug Desktop executable> [--headless]}
MODE=${2:-}
[[ "$DESKTOP" = /* && -x "$DESKTOP" ]]
[[ -z "$MODE" || "$MODE" = --headless ]]
cd "$(dirname "$0")/../../.."
BUILD_COMMIT=$(git rev-parse HEAD)
env -u GITHUB_SHA HYPERNEO_BUILD_COMMIT="$BUILD_COMMIT" bun run --cwd packages/web build

RUN=$(mktemp -d /tmp/desktop-first-run.XXXXXX)
DAEMON_PID=
DESKTOP_PID=
stop() {
  if [ -n "$1" ]; then
    kill "$1" 2>/dev/null || true
    wait "$1" 2>/dev/null || true
  fi
}
cleanup() {
  stop "$DESKTOP_PID"
  stop "$DAEMON_PID"
  rm -rf "$RUN"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$RUN/home" "$RUN/data" "$RUN/workspace"
ENV=(env -i HOME="$RUN/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
  TMPDIR="$RUN" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" HYPERNEO_BUILD_COMMIT="$BUILD_COMMIT")
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
[ "$PORT" != 8399 ]
BASE="http://127.0.0.1:$PORT"
DB="$RUN/data/daemon.db"

await() {
  for _ in $(seq 1 45); do
    if "$@"; then return; fi
    sleep 1
  done
  echo "FAIL: timed out waiting for $1" >&2
  return 1
}

ready() { [ -s "$RUN/data/setup-token" ] && curl -fsS -o /dev/null "$BASE/" 2>/dev/null; }
head_status() { curl -sSI -o /dev/null -w '%{http_code}' "$BASE/setup"; }
owner() { sqlite3 -readonly "$DB" "SELECT $1 FROM paired_devices WHERE kind='human' AND owner=1 AND revoked_at IS NULL"; }
owns_device() { [ "$(owner 'count(*)')" = 1 ]; }
websocket_opens() {
  if [ -f "$RUN/events.jsonl" ]; then
    awk '/"message":"client.websocket.open"/ { count++ } END { print count+0 }' "$RUN/events.jsonl"
  else
    echo 0
  fi
}
owner_returned() {
  [ "$(owner 'coalesce(last_seen_at, 0)')" -gt "$LAST_SEEN" ] &&
    [ "$(websocket_opens)" -gt "$WS_OPENS" ]
}
launch() {
  "${ENV[@]}" HYPERNEO_DESKTOP_PORT="$PORT" HYPERNEO_DESKTOP_WORKSPACE="$RUN/workspace" \
    "$DESKTOP" > "$RUN/desktop-$1.log" 2>&1 &
  DESKTOP_PID=$!
  echo "Desktop $1 PID: $DESKTOP_PID"
}

observe() {
  if [ "$MODE" = --headless ]; then return; fi
  echo "$1 Type pass after checking the Desktop window, or press Enter to fail."
  local result
  read -r result && [ "$result" = pass ]
}

"${ENV[@]}" HYPERNEO_LOG_FILE="$RUN/events.jsonl" bun packages/cli/main.ts --host 127.0.0.1 --port "$PORT" --db-path "$DB" \
  > "$RUN/daemon.log" 2>&1 &
DAEMON_PID=$!
await ready
printf '{"pid":%s,"port":%s,"url":"%s"}\n' "$DAEMON_PID" "$PORT" "$BASE" > "$RUN/data/runtime.json"

STATUS=$(head_status)
echo "Fresh daemon setup status: $STATUS"
[ "$STATUS" = 204 ]
launch first
await owns_device
echo "Active human owners after opening Desktop: $(owner 'count(*)')"
test ! -e "$RUN/data/setup-token"
STATUS=$(head_status)
echo "Setup status after grant: $STATUS"
[ "$STATUS" = 409 ]
observe 'Look for Set up HyperNeo and Name this device.'
stop "$DESKTOP_PID"
DESKTOP_PID=

LAST_SEEN=$(owner 'coalesce(last_seen_at, 0)')
WS_OPENS=$(websocket_opens)
launch returning
await owner_returned
echo "Returning Desktop authenticated as the existing owner"
observe 'Look for the Neo home screen.'
stop "$DESKTOP_PID"
DESKTOP_PID=
stop "$DAEMON_PID"
DAEMON_PID=
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "FAIL: daemon port still listening" >&2
  exit 1
fi
if [ "$MODE" = --headless ]; then
  echo 'PASS: initial grant and returning owner authenticated; daemon stopped and port free.'
else
  echo 'PASS: both Desktop windows observed; daemon stopped and port free.'
fi
