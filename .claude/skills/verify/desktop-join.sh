#!/bin/bash
# Proves Desktop's first-launch choice and code join against an isolated
# "other computer" daemon. Codes and credentials are never echoed.
# Usage: desktop-join.sh <absolute debug Desktop executable> [--interactive]
set -euo pipefail

DESKTOP=${1:?usage: desktop-join.sh <absolute debug Desktop executable> [--interactive]}
MODE=${2:-}
[[ "$DESKTOP" = /* && -x "$DESKTOP" ]]
[[ -z "$MODE" || "$MODE" = --interactive ]]
cd "$(dirname "$0")/../../.."
BUILD_COMMIT=$(git rev-parse HEAD)
env -u GITHUB_SHA HYPERNEO_BUILD_COMMIT="$BUILD_COMMIT" bun run --cwd packages/web build > /dev/null

RUN=$(mktemp -d /tmp/desktop-join.XXXXXX)
PIDS=()
stop_all() {
  for pid in ${PIDS[@]+"${PIDS[@]}"}; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  PIDS=()
  for port in ${SERVER_PORT:-} ${DESKTOP_PORT:-}; do
    local owner
    owner=$(lsof -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)
    [ -n "$owner" ] && kill $owner 2>/dev/null || true
  done
}
trap 'stop_all; if [ -n "${VERIFY_KEEP_RUN:-}" ]; then echo "Kept $RUN"; else rm -rf "$RUN"; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
await() {
  for _ in $(seq 1 60); do
    if "$@"; then return; fi
    sleep 1
  done
  echo "FAIL: timed out waiting for $1" >&2
  return 1
}
field() { python3 -c "import json,sys;print(json.load(sys.stdin)$1)"; }
listening() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
observe() {
  echo "$1 Type pass after checking the Desktop window, or press Enter to fail."
  local result
  read -r result && [ "$result" = pass ]
}

SERVER_PORT=$(free_port)
DESKTOP_PORT=$(free_port)
[ "$SERVER_PORT" != 8399 ] && [ "$DESKTOP_PORT" != 8399 ]
SERVER="http://127.0.0.1:$SERVER_PORT"
mkdir -p "$RUN/server/home" "$RUN/server/data"
BIN_PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
SERVER_ENV=(env -i HOME="$RUN/server/home" PATH="$BIN_PATH" TMPDIR="$RUN" NODE_ENV=test
  HYPERNEO_DATA_DIR="$RUN/server/data" HYPERNEO_BUILD_COMMIT="$BUILD_COMMIT")
"${SERVER_ENV[@]}" bun packages/cli/main.ts --host 127.0.0.1 --port "$SERVER_PORT" \
  --db-path "$RUN/server/data/daemon.db" < /dev/null > "$RUN/server/daemon.log" 2>&1 &
PIDS+=($!)
server_ready() { curl -fsS -o /dev/null "$SERVER/" 2>/dev/null && [ -S "$RUN/server/data/session-door.sock" ]; }
await server_ready
cli() { "${SERVER_ENV[@]}" HYPERNEO_SESSION_DOOR="$RUN/server/data/session-door.sock" bun packages/cli/main.ts "$@"; }
rpc() { HYPERNEO_DATA_DIR="$RUN/server/data" VERIFY_PORT=$SERVER_PORT bun .claude/skills/verify/rpc.ts "$@"; }
desktops() { sqlite3 -readonly "$RUN/server/data/daemon.db" "SELECT $1 FROM paired_devices WHERE kind='human' AND name='HyperNeo Desktop' AND revoked_at IS NULL"; }

FIRST=$(cli pair --name Laptop)
OWNER=$(curl -fsS -X POST "$SERVER/pair" -H 'content-type: application/json' \
  -d "{\"code\":\"$(echo "$FIRST" | field "['code']")\",\"name\":\"Laptop\"}" | field "['credential']")
made_code() {
  local made
  made=$(VERIFY_CREDENTIAL=$OWNER rpc device.pair.create '{"kind":"human"}')
  echo "Code made on the paired laptop: approval $(echo "$made" | field "['reply']['approval']")" >&2
  echo "$made" | field "['reply']['code']"
}

desktop_env() {
  mkdir -p "$RUN/$1/home"
  DESKTOP_HOME="$RUN/$1/home"
  DESKTOP_ENV=(env -i HOME="$DESKTOP_HOME" PATH="$BIN_PATH" TMPDIR="$RUN" NODE_ENV=test
    HYPERNEO_DATA_DIR="$RUN/$1/data" HYPERNEO_BUILD_COMMIT="$BUILD_COMMIT"
    HYPERNEO_DESKTOP_PORT="$DESKTOP_PORT" HYPERNEO_DESKTOP_WORKSPACE="$RUN/$1/workspace")
  STORE="$DESKTOP_HOME/Library/Application Support/io.hyperneo.app/servers.json"
}
launch() {
  "${DESKTOP_ENV[@]}" "$DESKTOP" > "$RUN/desktop-$1.log" 2>&1 &
  DESKTOP_PID=$!
  PIDS+=("$DESKTOP_PID")
  echo "Desktop $1 PID: $DESKTOP_PID"
}
stop_desktop() {
  kill "$DESKTOP_PID" 2>/dev/null || true
  wait "$DESKTOP_PID" 2>/dev/null || true
}
joined() { [ "$(desktops 'count(*)')" = 1 ] && [ -s "$STORE" ]; }
seen_after() { [ "$(desktops 'coalesce(last_seen_at, 0)')" -gt "$1" ]; }
check_store() {
  echo "Remembered: $(python3 -c "import json,sys;print([s['url'] for s in json.load(open(sys.argv[1]))])" "$STORE") mode $(stat -f '%Lp' "$STORE")"
  [ "$(stat -f '%Lp' "$STORE")" = 600 ]
}

desktop_env join
launch fresh
sleep 10
if listening "$DESKTOP_PORT" || [ -e "$RUN/join/data/data/daemon.db" ]; then
  echo "FAIL: a fresh Desktop started a local daemon without asking" >&2
  exit 1
fi
grep -q "showing the first-launch choice" "$RUN/desktop-fresh.log" ||
  { echo "FAIL: the splash never asked for the first-launch choice" >&2; exit 1; }
echo "Fresh Desktop is showing the choice: no local daemon, no database"
if [ "$MODE" = --interactive ]; then
  echo "Address: $SERVER"
  echo "Pairing code: $(made_code)"
  observe 'Choose Connect, enter only the address and press Connect: an error asks for a pairing code. Then enter the code and Connect: Neo opens.'
  await joined
  await seen_after 0
else
  stop_desktop
  CODE=$(made_code)
  env -i HOME="$DESKTOP_HOME" PATH="$HOME/.cargo/bin:$BIN_PATH" VERIFY_JOIN_ADDRESS="$SERVER" VERIFY_JOIN_CODE="$CODE" \
    CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/packages/desktop/src-tauri/target}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" \
    cargo test --locked --manifest-path packages/desktop/src-tauri/Cargo.toml --lib \
    desktop_join::tests::joins_a_live_daemon_with_a_pairing_code -- --exact --ignored --quiet > "$RUN/join-test.log" 2>&1 ||
    { cat "$RUN/join-test.log" >&2; exit 1; }
  echo "Joined with the code; the address alone and the reused code were refused"
  await joined
fi
echo "Desktop devices on the server: $(desktops 'count(*)')"
check_store
stop_desktop
[ ! -e "$RUN/join/data/data/daemon.db" ] && ! listening "$DESKTOP_PORT"
echo "No local daemon or database after joining"

LAST_SEEN=$(desktops 'coalesce(last_seen_at, 0)')
sleep 1
launch returning
returned() { seen_after "$LAST_SEEN"; }
await returned
echo "Relaunched Desktop reopened the joined server as the same device"
[ "$MODE" = --interactive ] && observe 'Look for Neo from the other computer, with no choice screen.'
stop_desktop

if [ "$MODE" = --interactive ]; then
  desktop_env local
  launch local
  observe 'Choose Run HyperNeo on this computer.'
  local_ready() { listening "$DESKTOP_PORT" && [ -e "$RUN/local/data/data/daemon.db" ]; }
  await local_ready
  echo "Run here started the bundled daemon on port $DESKTOP_PORT"
  observe 'Look for the first-run setup or Neo from this computer.'
fi

stop_all
for port in "$SERVER_PORT" "$DESKTOP_PORT"; do
  if listening "$port"; then
    echo "FAIL: port $port still listening" >&2
    exit 1
  fi
done
echo "PASS${MODE:+ ($MODE)}: Desktop asked first, joined by code, remembered the server and reopened it; ports free."
