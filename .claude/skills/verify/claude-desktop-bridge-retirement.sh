#!/bin/bash
# Usage: .claude/skills/verify/with-run.sh .claude/skills/verify/claude-desktop-bridge-retirement.sh <port>
# Seeds one job the removed Claude Desktop bridge left waiting, restarts the
# daemon and checks the job is closed and its sender's notice is enqueued.
set -euo pipefail
PORT=${1:?port}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"

"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
"$HERE/stop.sh" "$RUN" >/dev/null
sqlite3 "$DB" "INSERT INTO job_queue(id,queue,status,payload,max_retries,run_at,created_at)
  VALUES('stranded','claude_desktop_mods:s1:submit','pending',
  '{\"sessionId\":\"s1\",\"from\":\"session:neo\",\"kind\":\"submit\",\"text\":\"hi\"}',0,0,0)"
"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
for _ in $(seq 1 20); do
  [ "$(sqlite3 -readonly "$DB" "SELECT status FROM job_queue WHERE id = 'stranded'")" = dead ] && break
  sleep 1
done
sqlite3 -readonly "$DB" "SELECT id, status, error FROM job_queue WHERE id = 'stranded'"
notices=$(sqlite3 -readonly "$DB" "SELECT COUNT(*) FROM job_queue WHERE queue = 'mailbox' AND payload LIKE '%Claude Desktop submit stranded%'")
echo "notices: $notices"
[ "$notices" = 1 ] || { echo "FAIL: expected one notice" >&2; exit 1; }
echo "PASS: the waiting bridge job was closed and its sender was told"
