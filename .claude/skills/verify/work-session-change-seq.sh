#!/bin/bash
# work-session-change-seq.sh — prove the work session sync stamps change_seq.
#
# Usage: .claude/skills/verify/with-run.sh .claude/skills/verify/work-session-change-seq.sh <port>
#
# Seeds two Claude Code transcripts in the isolated HOME and a `claude` stub
# that lists the first as live, starts the daemon and waits for the sync to
# write both rows. It then touches the second transcript, restarts the daemon
# and waits for the next sync. Pass: two distinct numbers after the first
# start; after the restart the untouched row keeps its number and the touched
# row gets a higher one.
set -euo pipefail
PORT=${1:?port}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"
LIVE=11111111-1111-4111-8111-111111111111
IDLE=22222222-2222-4222-8222-222222222222
PROJECT="$RUN/home/.claude/projects/-tmp-change-seq"
mkdir -p "$PROJECT" "$RUN/bin"
for id in "$LIVE" "$IDLE"; do
  printf '{"type":"user","sessionId":"%s","cwd":"/tmp/change-seq","message":{"role":"user","content":"hi"}}\n' \
    "$id" >"$PROJECT/$id.jsonl"
done
printf '#!/bin/sh\necho %s\n' "'[{\"sessionId\":\"$LIVE\",\"status\":\"busy\",\"name\":\"Live\"}]'" >"$RUN/bin/claude"
chmod +x "$RUN/bin/claude"
trap '"$HERE/stop.sh" "$RUN" >/dev/null 2>&1 || true' EXIT

sql() { sqlite3 -readonly "$DB" "$1"; }
seq_of() { sql "SELECT change_seq FROM work_sessions WHERE id = '$1'"; }
rows() { sql "SELECT id, status, archived, change_seq FROM work_sessions ORDER BY id"; }
wait_for() {
  for _ in $(seq 1 90); do
    [ "$(sql "$1" 2>/dev/null || echo 0)" = 1 ] && return 0
    sleep 1
  done
  echo "FAIL: $2" >&2
  rows >&2
  return 1
}

"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
echo "marker: $(sql "SELECT key FROM migration_markers WHERE key = 'migration_554'")"
echo "columns: $(sql "SELECT group_concat(name) FROM pragma_table_info('work_sessions')")"
wait_for "SELECT count(DISTINCT change_seq) = 2 FROM work_sessions" "first sync did not stamp both rows"
echo "first start:"; rows
live_before=$(seq_of "$LIVE")
idle_before=$(seq_of "$IDLE")
"$HERE/stop.sh" "$RUN" >/dev/null
touch "$PROJECT/$IDLE.jsonl"
"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
wait_for "SELECT change_seq > $idle_before FROM work_sessions WHERE id = '$IDLE'" \
  "restart sync did not restamp the touched row"
echo "after restart with $IDLE touched:"; rows
[ "$(seq_of "$LIVE")" = "$live_before" ] || { echo "FAIL: untouched row changed number" >&2; exit 1; }
echo "PASS: untouched row kept $live_before; touched row $idle_before -> $(seq_of "$IDLE")"
