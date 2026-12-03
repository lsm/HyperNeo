#!/bin/bash
# Neo's memory review fires once after 20 human messages and never before.
set -euo pipefail
PORT=${1:?usage: neo-memory-review.sh <port> <run-dir>}
RUN=${2:?usage: neo-memory-review.sh <port> <run-dir>}
DIR=$(cd "$(dirname "$0")" && pwd)
export VERIFY_PORT=$PORT HYPERNEO_DATA_DIR="$RUN/data"
trap 'bash "$DIR/stop.sh" "$RUN" >/dev/null 2>&1 || true' EXIT
bash "$DIR/launch.sh" "$PORT" "$RUN"
DB="$RUN/data/daemon.db"
rpc() { bun "$DIR/rpc.ts" "$@"; }
q() { sqlite3 "file:$DB?mode=ro" "$1"; }
fail() { echo "FAIL: $*"; exit 1; }
rpc rpc:providers.create '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
root=$(rpc neo.open '{}' | bun -e 'const t=await Bun.stdin.text();const m=t.match(/"sessionId":\s*"([^"]+)"/);console.log(m?m[1]:"")')
[ -n "$root" ] || fail "neo.open returned no sessionId"
echo "root=$root"

schedule=""
for _ in $(seq 1 30); do
  schedule=$(q "SELECT id FROM session_schedules WHERE source_kind='memory_review' AND source_id='$root'")
  [ -n "$schedule" ] && break
  sleep 1
done
[ -n "$schedule" ] || fail "no memory_review schedule for the Neo session"
echo "schedules for Neo: $(q "SELECT count(*) FROM session_schedules WHERE source_kind='memory_review'") cadence=$(q "SELECT cadence_kind || ' ' || every_ms FROM session_schedules WHERE id='$schedule'") cursor=$(q "SELECT note FROM session_schedules WHERE id='$schedule'")"

reviews() { q "SELECT count(*) FROM sdk_messages WHERE session_id='$root' AND message_type='user' AND sdk_message LIKE '%Memory review: read the human messages%'"; }
idle() { # wait until every turn Neo started has a result row
  for _ in $(seq 1 90); do
    [ "$(q "SELECT count(*) FROM sdk_messages WHERE session_id='$root' AND message_type='result'")" -ge "$1" ] && sleep 1 && return 0
    sleep 1
  done
  fail "Neo did not settle after $1 turns"
}
send() {
  rpc neo.message.send "{\"sessionId\":\"$root\",\"requestId\":\"$(uuidgen | tr A-Z a-z)\",\"content\":\"Synthetic ask $1: keep replies short.\"}" >/dev/null
  idle "$1"
}
check() { # make the pending 15-minute check due now and return its outcome
  local before job
  before=$(q "SELECT count(*) FROM session_schedule_runs WHERE schedule_id='$schedule'")
  job=$(q "SELECT pending_job_id FROM session_schedules WHERE id='$schedule'")
  sqlite3 "$DB" "UPDATE job_queue SET run_at = $(($(date +%s) * 1000)) WHERE id = '$job'"
  for _ in $(seq 1 30); do
    [ "$(q "SELECT count(*) FROM session_schedule_runs WHERE schedule_id='$schedule'")" -gt "$before" ] && break
    sleep 1
  done
  q "SELECT outcome FROM session_schedule_runs WHERE schedule_id='$schedule' ORDER BY id DESC LIMIT 1"
}

for i in $(seq 1 19); do send "$i"; done
asks=$(q "SELECT count(*) FROM neo_conversation_asks")
outcome=$(check)
echo "after $asks asks: outcome=$outcome reviews=$(reviews)"
[ "$asks" = 19 ] && [ "$outcome" = skipped_not_due ] && [ "$(reviews)" = 0 ] || fail "review fired or schedule misbehaved before 20 asks"
[ "$(q "SELECT status FROM session_schedules WHERE id='$schedule'")" = active ] || fail "not_due closed the schedule"

send 20
outcome=$(check)
for _ in $(seq 1 15); do [ "$(reviews)" -ge 1 ] && break; sleep 1; done
idle 21
echo "after 20 asks: outcome=$outcome reviews=$(reviews) cursor=$(q "SELECT note FROM session_schedules WHERE id='$schedule'") last ask=$(q "SELECT max(sequence) FROM neo_conversation_asks")"
[ "$outcome" = fired ] && [ "$(reviews)" = 1 ] || fail "expected exactly one review after 20 asks"
[ "$(q "SELECT note FROM session_schedules WHERE id='$schedule'")" = "Neo memory review after ask $(q "SELECT max(sequence) FROM neo_conversation_asks")" ] || fail "cursor not committed"
wake_title=$(q "SELECT json_extract(metadata_json, '$.title') FROM session_schedule_wakes WHERE session_id='$root' AND json_extract(metadata_json, '$.scheduleId')='$schedule'")
echo "wake title: $wake_title"
[ "$wake_title" = "Neo memory review after ask 0" ] || fail "the wake did not keep the title it was delivered with"

outcome=$(check)
echo "next check: outcome=$outcome reviews=$(reviews)"
[ "$outcome" = skipped_not_due ] && [ "$(reviews)" = 1 ] || fail "review repeated without new asks"
mkdir -p "$RUN/evidence"
q "SELECT sdk_message FROM sdk_messages WHERE session_id='$root' AND sdk_message LIKE '%Memory review: read the human messages%'" >"$RUN/evidence/memory-review-message.json"
q "SELECT due_at, fired_at, outcome, message_id FROM session_schedule_runs WHERE schedule_id='$schedule' ORDER BY id" >"$RUN/evidence/memory-review-runs.txt"
grep -q 'Synthetic ask 1:' "$RUN/evidence/memory-review-message.json" && grep -q 'Synthetic ask 20:' "$RUN/evidence/memory-review-message.json" || fail "review message is missing asks"
echo "PASS: one memory review after 20 asks, none before, cursor moved, schedule stays active"
