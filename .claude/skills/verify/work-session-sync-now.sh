#!/bin/bash
# work-session-sync-now.sh — prove a work verb syncs its adapter at once.
#
# Usage: .claude/skills/verify/with-run.sh .claude/skills/verify/work-session-sync-now.sh <port>
#
# Seeds one Claude Code transcript and a stateful `claude` stub that lists it
# as a live background session until `claude stop` removes it. After the first
# sync writes the row as running, it calls work.stop over RPC. Pass: the row
# turns stopped within 10 s, long before the 60 s backstop sync.
set -euo pipefail
PORT=${1:?port}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"
ID=33333333-3333-4333-8333-333333333333
PROJECT="$RUN/home/.claude/projects/-tmp-sync-now"
STATE="$RUN/bin/claude-agents.json"
mkdir -p "$PROJECT" "$RUN/bin"
printf '{"type":"user","sessionId":"%s","cwd":"/tmp/sync-now","message":{"role":"user","content":"hi"}}\n' \
  "$ID" >"$PROJECT/$ID.jsonl"
printf '[{"id":"bg1","kind":"background","sessionId":"%s","status":"busy","state":"running","name":"Live"}]' \
  "$ID" >"$STATE"
cat >"$RUN/bin/claude" <<STUB
#!/bin/sh
case "\$1" in
  agents) cat "$STATE" ;;
  stop) echo '[]' >"$STATE" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$RUN/bin/claude"
trap '"$HERE/stop.sh" "$RUN" >/dev/null 2>&1 || true' EXIT

sql() { sqlite3 -readonly "$DB" "$1"; }
row() { sql "SELECT status, change_seq FROM work_sessions WHERE id = '$ID'"; }
wait_for() {
  for _ in $(seq 1 "$2"); do
    [ "$(sql "$1" 2>/dev/null || echo 0)" = 1 ] && return 0
    sleep 1
  done
  return 1
}

"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
wait_for "SELECT status = 'running' FROM work_sessions WHERE id = '$ID'" 90 ||
  { echo "FAIL: first sync did not write the running row" >&2; exit 1; }
echo "before stop: $(row)"
started=$(date +%s)
HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT=$PORT bun "$HERE/rpc.ts" work.stop \
  "{\"ref\":{\"adapter\":\"claude-code\",\"id\":\"$ID\"}}"
wait_for "SELECT status = 'stopped' FROM work_sessions WHERE id = '$ID'" 10 ||
  { echo "FAIL: row not stopped within 10 s: $(row)" >&2; exit 1; }
echo "after stop: $(row) in $(($(date +%s) - started)) s"
echo "adapter sync jobs: $(sql "SELECT count(*) FROM job_queue WHERE queue = 'work.sessions.sync.adapter'")"
echo "PASS: work.stop synced claude-code without waiting for the 60 s sync"
