#!/bin/bash
# hyperneo-work-sessions.sh — prove HyperNeo sessions land in work_sessions
# from their own state write, not only from the 60 s sync.
#
# Usage: .claude/skills/verify/with-run.sh .claude/skills/verify/hyperneo-work-sessions.sh <port>
#
# Starts the daemon, waits for the startup sync, then creates a HyperNeo
# session and archives it over RPC. Pass: each change shows up in its
# work_sessions row within 10 s (the next sync is 60 s away), the archive as
# status stopped with archived 1 and a higher change_seq.
set -euo pipefail
PORT=${1:?port}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"
export HYPERNEO_DATA_DIR="$RUN/data"
trap '"$HERE/stop.sh" "$RUN" >/dev/null 2>&1 || true' EXIT

sql() { sqlite3 -readonly "$DB" "$1"; }
rpc() { VERIFY_PORT=$PORT bun "$HERE/rpc.ts" "$@"; }
row() { sql "SELECT status, archived, change_seq FROM work_sessions WHERE adapter = 'hyperneo' AND id = '$1'"; }
wait_for() {
  for _ in $(seq 1 10); do
    [ "$(sql "$1" 2>/dev/null || echo 0)" = 1 ] && return 0
    sleep 1
  done
  echo "FAIL: $2" >&2
  sql "SELECT adapter, id, status, archived, change_seq FROM work_sessions" >&2
  return 1
}

"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
rpc rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
wait_for "SELECT count(*) > 0 FROM job_queue WHERE queue = 'work.sessions.sync' AND status = 'completed'" \
  "startup sync did not run"

id=$(rpc rpc:session.create "$(jq -nc --arg path "$RUN/Work" \
  '{config:{provider:"anthropic",model:"sonnet",thinkingLevel:"off"},workspacePath:$path,title:"Work session row",worktreeMode:"direct"}')" |
  jq -er '.reply.sessionId')
echo "session type: $(sql "SELECT type FROM sessions WHERE id = '$id'")"
wait_for "SELECT count(*) = 1 FROM work_sessions WHERE adapter = 'hyperneo' AND id = '$id' AND archived = 0" \
  "created session has no work_sessions row"
created=$(row "$id")
echo "after create: $created"

rpc rpc:session.archive "$(jq -nc --arg id "$id" '{sessionId:$id}')" | jq -e '.reply.success' >/dev/null
before=${created##*|}
wait_for "SELECT status = 'stopped' AND archived = 1 AND change_seq > $before FROM work_sessions WHERE adapter = 'hyperneo' AND id = '$id'" \
  "archive did not reach the work_sessions row"
echo "after archive: $(row "$id")"
echo "PASS: create and archive reached work_sessions within 10 s each"
