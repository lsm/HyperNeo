#!/bin/bash
set -euo pipefail
scratch=${1:?absolute scratch directory required}
output=${2:?absolute screenshot directory required}
here=$(cd "$(dirname "$0")" && pwd)
[[ "$scratch" = /* && "$output" = /* && "$(bun --version)" = 1.5.0 ]]
mkdir -p "$output"
run=$(mktemp -d "$scratch/run.XXXXXX")
mkdir -p "$run"/{home,tmp,data,bin}
cp .claude/skills/verify/gh-stub.sh "$run/bin/gh"
clean=(env -i HOME="$run/home" TMPDIR="$run/tmp" PATH="$run/bin:$PATH"
  NODE_ENV=test HYPERNEO_DATA_DIR="$run/data" LOG_LEVEL=warn)
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
[[ "$port" != 8399 ]]
"${clean[@]}" bun --preload "$here/drawer-provider-review-fixture.ts" packages/cli/main.ts --port "$port" --host 127.0.0.1 --db-path "$run/data/daemon.db" >"$run/daemon.log" 2>&1 &
pid=$!
cleanup() {
  code=$?
  trap - EXIT
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  cp "$run/daemon.log" "$scratch/daemon.log"
  rm -rf "$run"
  printf 'browser proof exit=%s screenshots=%s\n' "$code" "$(find "$output" -name '*.png' | wc -l | tr -d ' ')"
  exit "$code"
}
trap cleanup EXIT
for _ in $(seq 1 100); do
  kill -0 "$pid"
  if [[ -S "$run/data/session-door.sock" ]] && curl -fs -o /dev/null "http://127.0.0.1:$port/neo"; then break; fi
  sleep 0.2
done
code=$("${clean[@]}" HYPERNEO_SESSION_DOOR="$run/data/session-door.sock" bun packages/cli/main.ts pair --kind human | python3 -c 'import json,sys; print(json.load(sys.stdin)["code"])')
PAIR_CODE="$code" node "$here/drawer-provider-review.mjs" "$port" "$output"
