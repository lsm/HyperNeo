#!/bin/bash
# Usage: with-run.sh workspace-file-index.sh [port]
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
: "${RUN:?run this through with-run.sh}"
PORT=${1:-9311}
export VERIFY_PORT=$PORT VERIFY_WORKSPACE="$RUN/workspace" HYPERNEO_DATA_DIR="$RUN/data"
mkdir -p "$VERIFY_WORKSPACE/src"
echo ignored-note.md > "$VERIFY_WORKSPACE/.gitignore"
touch "$VERIFY_WORKSPACE/src/first-note.md" "$VERIFY_WORKSPACE/ignored-note.md"

search() {
  bun "$HERE/rpc.ts" rpc:reference.search "{\"sessionId\":\"global\",\"query\":\"$1\"}"
}
found() { search "$1" | grep -q "\"id\": \"$2\""; }
wait_for() {
  local limit=$((SECONDS + $3))
  until found "$1" "$2"; do
    (( SECONDS < limit )) || { echo "FAIL: $2 not found within $3 s"; exit 1; }
    sleep 2
  done
}

"$HERE/launch.sh" "$PORT" "$RUN"
wait_for first-note src/first-note.md 10
if found ignored-note ignored-note.md; then echo "FAIL: ignored file listed"; exit 1; fi
echo "startup: src/first-note.md found, ignored-note.md hidden"

touch "$VERIFY_WORKSPACE/src/second-note.md"
rm "$VERIFY_WORKSPACE/src/first-note.md"
wait_for second-note src/second-note.md 75
if found first-note src/first-note.md; then echo "FAIL: deleted file still listed"; exit 1; fi
echo "refresh: src/second-note.md found, src/first-note.md gone"

kill -TERM "$(cat "$RUN/daemon.pid")"
for _ in $(seq 1 20); do
  if ! kill -0 "$(cat "$RUN/daemon.pid")" 2>/dev/null; then echo "PASS: daemon stopped"; exit 0; fi
  sleep 1
done
echo "FAIL: daemon still running after 20 s"
exit 1
