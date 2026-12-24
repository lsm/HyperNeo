#!/usr/bin/env bash
set -euo pipefail

BINARY=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
RUN=$(mktemp -d /private/tmp/hyperneo-reach.XXXXXX)
PIDS=()
cleanup() {
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$RUN"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

for port in 9321 9322 9421 9422; do
  ! lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 || { echo "port $port is busy"; exit 1; }
done
for name in own other; do mkdir -p "$RUN/$name/home"; done
bun "$REPO/.claude/skills/verify/tls-front.ts" 9421 9321 "$RUN/own/tls" >"$RUN/own/front.log" 2>&1 &
PIDS+=($!)
bun "$REPO/.claude/skills/verify/tls-front.ts" 9422 9322 "$RUN/other/tls" >"$RUN/other/front.log" 2>&1 &
PIDS+=($!)
until [ -s "$RUN/own/tls/front.crt" ] && [ -s "$RUN/other/tls/front.crt" ]; do sleep 1; done
cat "$RUN/own/tls/front.crt" "$RUN/other/tls/front.crt" >"$RUN/fronts.crt"

start() {
  env -i HOME="$RUN/$1/home" PATH=/usr/bin:/bin NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/$1/data" \
    NODE_EXTRA_CA_CERTS="$RUN/fronts.crt" "$BINARY" --port "$2" --host 127.0.0.1 \
    >"$RUN/$1/daemon.log" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 60); do
    [ -S "$RUN/$1/data/session-door.sock" ] && curl -sf "http://127.0.0.1:$2/" >/dev/null && return
    sleep 1
  done
  cat "$RUN/$1/daemon.log"
  exit 1
}
start own 9321
start other 9322

create() {
  printf 'header = "authorization: Bearer %s"\n' "$(cat "$RUN/own/data/local-rpc.credential")" |
    curl -s -K - --unix-socket "$RUN/own/data/session-door.sock" http://door/ \
      -H 'content-type: application/json' \
      -d "{\"sender\":\"claude-code:verify\",\"name\":\"device.pair.create\",\"input\":{\"kind\":\"human\",\"confirm\":\"two-way\",\"qr\":\"combined\",\"address\":\"$1\"}}" |
    sed -E 's/"code":"[A-Z0-9]+"/"code":"<code>"/'
  echo
}
own=$(create https://127.0.0.1:9421)
other=$(create https://127.0.0.1:9422)
echo "own front:   $own"
echo "other front: $other"
grep -q '"address":"https://127.0.0.1:9421"' <<<"$own"
! grep -q '"address"' <<<"$other"
echo "PASS: only the address that reaches this daemon is kept"
