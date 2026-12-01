#!/bin/bash
# work-activity-read.sh — prove work.activity.read pages a snapshot under one
# baseline and resumes from it with the changes made meanwhile.
#
# Usage: .claude/skills/verify/with-run.sh .claude/skills/verify/work-activity-read.sh <port>
#
# Starts the daemon, creates two HyperNeo sessions, reads the snapshot one row
# per page, archives one session between pages, then resumes from the
# snapshot cursor. Pass: the snapshot lists both sessions under one cursor and
# the resume returns the archive as work.state archived true.
set -euo pipefail
PORT=${1:?port}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"
export HYPERNEO_DATA_DIR="$RUN/data"
trap '"$HERE/stop.sh" "$RUN" >/dev/null 2>&1 || true' EXIT

sql() { sqlite3 -readonly "$DB" "$1"; }
rpc() { VERIFY_PORT=$PORT bun "$HERE/rpc.ts" "$@"; }
read_page() {
  rpc work.activity.read "$1" | tee -a "$RUN/evidence/pages.jsonl" |
    jq -ec '.reply | if .error then error("refused: \(.error)") else (.value // .) end'
}
fail() {
  echo "FAIL: $1" >&2
  exit 1
}
wait_for() {
  for _ in $(seq 1 10); do
    [ "$(sql "$1" 2>/dev/null || echo 0)" = 1 ] && return 0
    sleep 1
  done
  fail "$2"
}
create() {
  rpc rpc:session.create "$(jq -nc --arg path "$RUN/Work" --arg title "$1" \
    '{config:{provider:"anthropic",model:"sonnet",thinkingLevel:"off"},workspacePath:$path,title:$title,worktreeMode:"direct"}')" |
    jq -er '.reply.sessionId'
}

mkdir -p "$RUN/evidence"
"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
rpc rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
first=$(create "Activity one")
second=$(create "Activity two")
wait_for "SELECT count(*) = 2 FROM work_sessions WHERE adapter = 'hyperneo' AND id IN ('$first', '$second')" \
  "created sessions have no work_sessions rows"
rows=$(sql "SELECT count(*) FROM work_sessions")
echo "work_sessions rows: $rows"

page=$(read_page '{"limit":1}')
baseline=$(jq -er '.cursor' <<<"$page")
seen=$(jq -r '.events[].ref.id' <<<"$page")
pages=1
rpc rpc:session.archive "$(jq -nc --arg id "$first" '{sessionId:$id}')" | jq -e '.reply.success' >/dev/null
wait_for "SELECT archived = 1 FROM work_sessions WHERE adapter = 'hyperneo' AND id = '$first'" \
  "archive did not reach the work_sessions row"
while next=$(jq -er '.next // empty' <<<"$page"); do
  page=$(read_page "$(jq -nc --arg c "$next" '{cursor:$c,limit:1}')")
  [ "$(jq -r '.cursor' <<<"$page")" = "$baseline" ] || fail "snapshot page changed its baseline"
  [ "$(jq -r '.snapshot' <<<"$page")" = true ] || fail "snapshot page lost snapshot: true"
  seen+=$'\n'$(jq -r '.events[].ref.id' <<<"$page")
  pages=$((pages + 1))
done
echo "snapshot: $pages pages under one baseline"
[ "$pages" = "$rows" ] || fail "expected $rows one-row pages, got $pages"
grep -qx "$first" <<<"$seen" || fail "snapshot missed the first session"
grep -qx "$second" <<<"$seen" || fail "snapshot missed the second session"

resumed=$(read_page "$(jq -nc --arg c "$baseline" '{cursor:$c,limit:50}')")
jq -c '.events[] | {kind, ref, status, archived}' <<<"$resumed"
jq -e --arg id "$first" \
  '[.events[] | select(.kind == "work.state" and .ref.id == $id and .archived == true)] | length == 1' \
  <<<"$resumed" >/dev/null || fail "resume did not replay the archive"
after=$(read_page "$(jq -nc --arg c "$(jq -r '.cursor' <<<"$resumed")" '{cursor:$c,limit:50}')")
[ "$(jq '.events | length' <<<"$after")" = 0 ] || fail "a caught-up cursor returned events"
echo "PASS: snapshot paged under one baseline; resume replayed the archive; caught-up read is empty"
