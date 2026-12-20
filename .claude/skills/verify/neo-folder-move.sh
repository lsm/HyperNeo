#!/bin/bash
# Move a legacy data-root Neo folder to the worker root on startup, then resume its SDK session.
set -euo pipefail
PORT=${1:?usage: neo-folder-move.sh <port> <fresh-absolute-run-dir>}
RUN=${2:-${RUN:?usage: neo-folder-move.sh <port> <fresh-absolute-run-dir>}}
case "$RUN" in /*) ;; *) echo 'Use an absolute run directory' >&2; exit 2 ;; esac
if [[ "$PORT" = 8399 ]]; then echo 'refusing 8399: that is the real daemon port' >&2; exit 2; fi
DIR=$(cd "$(dirname "$0")" && pwd)
export VERIFY_PORT="$PORT" HYPERNEO_DATA_DIR="$RUN/data" VERIFY_WORKER_ROOT="$RUN/home/HyperNeo/Workers"
DB="$RUN/data/daemon.db"
OLD="$RUN/data/Neo"
NEW="$RUN/home/HyperNeo/Workers/Neo"
CLAUDE_PROJECTS="$RUN/home/.claude/projects"

rpc() { bun "$DIR/rpc.ts" "$@"; }
dash() { bun -e 'const {realpathSync}=require("node:fs");console.log(realpathSync(process.argv[1]).replace(/[/.]/g,"-"))' "$1"; }
session_id() { bun -e 'const t=await Bun.stdin.text();const m=t.match(/"sessionId":\s*"([^"]+)"/);console.log(m?m[1]:"")'; }
wait_sdk() {
  for _ in $(seq 1 90); do
    [ -n "$(sqlite3 -readonly "$DB" "SELECT sdk_session_id FROM sessions WHERE id = '$ROOT';")" ] && return 0
    sleep 1
  done
  echo 'FAIL: first turn left no sdk_session_id'
  return 1
}
wait_idle() {
  for _ in $(seq 1 90); do
    local state
    state=$(sqlite3 -readonly "$DB" "SELECT processing_state FROM sessions WHERE id = '$ROOT';")
    grep -q '"status":"processing"' <<<"$state" || return 0
    sleep 1
  done
  echo 'FAIL: Neo session never went idle'
  return 1
}

bash "$DIR/launch.sh" "$PORT" "$RUN"

rpc rpc:providers.create '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
ROOT=$(rpc neo.open '{}' | session_id)
[ -n "$ROOT" ] || { echo 'FAIL: neo.open returned no sessionId'; exit 1; }
rpc neo.message.send "{\"sessionId\":\"$ROOT\",\"requestId\":\"$(uuidgen | tr A-Z a-z)\",\"content\":\"Reply with the single word ready.\"}" > "$RUN/evidence/send1.json"
wait_sdk
wait_idle
SDK=$(sqlite3 -readonly "$DB" "SELECT sdk_session_id FROM sessions WHERE id = '$ROOT';")

bash "$DIR/stop.sh" "$RUN"

NEWDASH=$(dash "$NEW")
mkdir -p "$(dirname "$OLD")"
[ -d "$NEW" ] || mkdir -p "$NEW"
mv "$NEW" "$OLD"
OLDDASH=$(dash "$OLD")
[ -f "$CLAUDE_PROJECTS/$NEWDASH/$SDK.jsonl" ] || { echo 'FAIL: SDK transcript missing from projects dir'; exit 1; }
mv "$CLAUDE_PROJECTS/$NEWDASH" "$CLAUDE_PROJECTS/$OLDDASH"
sqlite3 "$DB" "UPDATE sessions SET workspace_path = '$OLD', sdk_origin_path = '$OLD' WHERE id = '$ROOT';"
printf 'neo folder move marker\n' > "$OLD/verify-marker.md"
git -C "$OLD" init -q
git -C "$OLD" -c user.name=verify -c user.email=verify@example.com add verify-marker.md
git -C "$OLD" -c user.name=verify -c user.email=verify@example.com commit -qm marker

bash "$DIR/launch.sh" "$PORT" "$RUN"

[ ! -e "$OLD" ] || { echo 'FAIL: legacy data-root Neo folder still present'; exit 1; }
[ -f "$NEW/verify-marker.md" ] || { echo 'FAIL: marker not in worker-root Neo folder'; exit 1; }
ROW=$(sqlite3 -readonly "$DB" "SELECT workspace_path || '|' || sdk_origin_path FROM sessions WHERE id = '$ROOT';")
echo "$ROW" > "$RUN/evidence/session-row.txt"
grep -q "^$NEW|" <<<"$ROW" || { echo 'FAIL: record not moved to worker root'; exit 1; }

HOME_READ=$(rpc neo.home.read '{"path":"verify-marker.md"}')
echo "$HOME_READ" > "$RUN/evidence/home-read.json"
grep -q 'neo folder move marker' <<<"$HOME_READ" || { echo 'FAIL: Neo home did not read from the moved folder'; exit 1; }

rpc neo.message.send "{\"sessionId\":\"$ROOT\",\"requestId\":\"$(uuidgen | tr A-Z a-z)\",\"content\":\"Reply with the single word again.\"}" > "$RUN/evidence/send2.json"
for _ in $(seq 1 120); do
  [ "$(sqlite3 -readonly "$DB" "SELECT sdk_origin_path FROM sessions WHERE id = '$ROOT';")" = "$NEW" ] && break
  sleep 1
done
[ -f "$CLAUDE_PROJECTS/$NEWDASH/$SDK.jsonl" ] || { echo 'FAIL: SDK transcript not recovered under the new workspace'; exit 1; }
RESUMED=$(sqlite3 -readonly "$DB" "SELECT sdk_origin_path FROM sessions WHERE id = '$ROOT';")
echo "$RESUMED" > "$RUN/evidence/resumed-origin.txt"
grep -qx "$NEW" <<<"$RESUMED" || { echo 'FAIL: resumed turn did not adopt the new workspace as SDK origin'; exit 1; }

bash "$DIR/stop.sh" "$RUN"
echo 'PASS: startup moved the legacy Neo folder, Neo home reads the new root, and the next turn resumed its SDK session'
