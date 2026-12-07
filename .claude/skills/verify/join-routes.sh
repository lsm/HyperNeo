#!/bin/bash
# Browser join routes on an isolated CLI daemon: refused while the first-device
# window is open, then owner setup, transport refusals, a loopback join approved
# by typed code, a join through a trusted HTTPS proxy, and the poll and
# completion bounds. The joined cookie must open the WebSocket.
# Usage: join-routes.sh <port>   (never 8399). Cookies and tokens are never echoed.
set -euo pipefail
PORT=${1:?usage: join-routes.sh <port>}
[ "$PORT" = 8399 ] && { echo "refusing 8399"; exit 1; }
lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && { echo "port $PORT is busy"; exit 1; }
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
RUN=$(mktemp -d "${TMPDIR:-/tmp}/join-routes.XXXXXX")
mkdir -p "$RUN/home" "$RUN/data"
ENV=(env -i HOME="$RUN/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
  TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data")
BASE="http://127.0.0.1:$PORT"
HTTPS_HOST=box.tail0000.ts.net
PID=
FAILED=0
cd "$ROOT"
cleanup() { [ -n "$PID" ] && kill "$PID" 2>/dev/null; wait 2>/dev/null; rm -rf "$RUN"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
check() {
  if [ "$2" = "$3" ]; then echo "PASS $1: $3"; else echo "FAIL $1: expected '$2', got '$3'"; FAILED=1; fi
}
ws() { curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$BASE/ws" -H 'Connection: Upgrade' \
  -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  -H "origin: $BASE" ${1:+-H "cookie: $1"} || true; }
helper() {
  "${ENV[@]}" JOIN_BASE="$BASE" JOIN_HTTPS_HOST="$HTTPS_HOST" JOIN_OWNER_COOKIE="${COOKIE:-}" \
    bun .claude/skills/verify/join-routes.ts "$1" "$RUN/join-cookie" || FAILED=1
}

"${ENV[@]}" bun run packages/cli/main.ts --port "$PORT" --host 127.0.0.1 \
  --db-path "$RUN/data/daemon.db" < /dev/null > "$RUN/daemon.log" 2>&1 &
PID=$!
for _ in $(seq 1 120); do curl -fs -o /dev/null "$BASE/" && break; sleep 1; done

helper first-device
check "join rows after the refused request" 0 "$(sqlite3 -readonly "$RUN/data/daemon.db" \
  'SELECT count(*) FROM pairing_requests WHERE browser_join = 1')"

TOKEN=$(cat "$RUN/data/setup-token")
check "owner setup" 200 "$(curl -s -D "$RUN/headers" -o /dev/null -w '%{http_code}' -X POST "$BASE/setup" \
  -H 'content-type: application/json' -H "origin: $BASE" -d "{\"token\":\"$TOKEN\"}")"
COOKIE=$(sed -n 's/^set-cookie: \(hyperneo_device=[^;]*\).*/\1/Ip' "$RUN/headers" | tr -d '\r')
check "allow the HTTPS proxy host" True "$("${ENV[@]}" VERIFY_PORT="$PORT" VERIFY_ORIGIN="$BASE" \
  VERIFY_CREDENTIAL="${COOKIE#*=}" bun .claude/skills/verify/rpc.ts rpc:settings.global.update \
  "{\"updates\":{\"allowedHosts\":[\"$HTTPS_HOST\"]}}" |
  python3 -c 'import json,sys;print(json.load(sys.stdin)["reply"].get("success",False))')"

check "WebSocket without a device" 401 "$(ws)"
helper routes
check "WebSocket with the joined cookie" 101 "$(ws "$(cat "$RUN/join-cookie")")"
check "joined human devices" 2 "$(sqlite3 -readonly "$RUN/data/daemon.db" \
  "SELECT count(*) FROM paired_devices WHERE kind='human' AND name='Verify' AND revoked_at IS NULL")"
check "join requests at the address cap of one client" 2 "$(sqlite3 -readonly "$RUN/data/daemon.db" \
  "SELECT count(*) FROM pairing_requests WHERE browser_join = 1 AND client_address = '203.0.113.9'")"
[ "$FAILED" = 0 ] && echo "join-routes: all checks passed" || echo "join-routes: FAILED"
exit "$FAILED"
