#!/bin/bash
# claude-registrations-sync.sh — prove a Claude registration change syncs work_sessions.
#
# Usage: .claude/skills/verify/with-run.sh .claude/skills/verify/claude-registrations-sync.sh <port>
#
# Seeds one Claude Code transcript, one registration file and a `claude` stub
# that lists the session as live. After the first sync writes the row as
# running, the stub stops listing it and the registration file is removed,
# with no work verb. Pass: the row turns stopped within 10 s, long before the
# 60 s backstop sync.
set -euo pipefail
PORT=${1:?port}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"
ID=44444444-4444-4444-8444-444444444444
PROJECT="$RUN/home/.claude/projects/-tmp-registrations"
REGISTRATIONS="$RUN/home/.claude/sessions"
STATE="$RUN/bin/claude-agents.json"
mkdir -p "$PROJECT" "$REGISTRATIONS" "$RUN/bin"
printf '{"type":"user","sessionId":"%s","cwd":"/tmp/registrations","message":{"role":"user","content":"hi"}}\n' \
  "$ID" >"$PROJECT/$ID.jsonl"
printf '{"pid":424242,"sessionId":"%s","cwd":"/tmp/registrations"}\n' "$ID" >"$REGISTRATIONS/424242.json"
printf '[{"id":"bg1","kind":"background","sessionId":"%s","status":"busy","state":"running","name":"Live"}]' \
  "$ID" >"$STATE"
cat >"$RUN/bin/claude" <<STUB
#!/bin/sh
case "\$1" in
  agents) cat "$STATE" ;;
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
echo "before: $(row)"
sleep 2
started=$(date +%s)
echo '[]' >"$STATE"
rm "$REGISTRATIONS/424242.json"
wait_for "SELECT status = 'stopped' FROM work_sessions WHERE id = '$ID'" 10 ||
  { echo "FAIL: row not stopped within 10 s: $(row)" >&2; exit 1; }
echo "after: $(row) in $(($(date +%s) - started)) s"
echo "adapter sync jobs: $(sql "SELECT group_concat(json_extract(payload, '$.adapter')) FROM job_queue WHERE queue = 'work.sessions.sync.adapter'")"
echo "PASS: a registration change synced claude-code without a work verb or the 60 s sync"
