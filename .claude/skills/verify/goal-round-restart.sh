#!/bin/bash
# Usage: VERIFY_KEEP_RUN=1 with-run.sh bash .claude/skills/verify/goal-round-restart.sh <port>
set -euo pipefail
PORT=${1:?usage: goal-round-restart.sh <port>}
: "${RUN:?run under with-run.sh}"
cd "$(dirname "$0")/../../.."
trap 'bash .claude/skills/verify/stop.sh "$RUN" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export VERIFY_MOCK=goal-round-script-api.ts HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT"
DB="$RUN/data/daemon.db"
q() { sqlite3 -readonly "$DB" "$1"; }
wait_for() {
  for _ in $(seq 1 720); do [ -n "$(eval "$1")" ] && return 0; sleep 0.5; done
  echo "FAIL timed out waiting for $2"; exit 1
}
.claude/skills/verify/launch.sh "$PORT" "$RUN"
bun .claude/skills/verify/rpc.ts rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' > /dev/null
OWNER=$(bun .claude/skills/verify/rpc.ts neo.open '{}' | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).reply.sessionId)')
PLANNER='{"provider":"anthropic","model":"sonnet","effort":"low"}'
bun .claude/skills/verify/rpc.ts goal.session.create \
  "{\"ownerSessionId\":\"$OWNER\",\"title\":\"Restarted goal\",\"doneTest\":\"Done\",\"planner\":$PLANNER,\"sink\":{\"id\":\"neo.todo\",\"settings\":{}}}" \
  > "$RUN/evidence/create.json"
GOAL=$(bun -e 'console.log(JSON.parse(await Bun.file(process.argv[1]).text()).reply.goal.id)' "$RUN/evidence/create.json")
wait_for '[ -f "$RUN/home/goal-round-stalled" ] && echo y' 'the round turn to reach the model'
ROUND=$(q "SELECT id FROM goal_rounds WHERE goal_id = '$GOAL'")
q "SELECT status, processing_state FROM sessions WHERE id = '$ROUND'" > "$RUN/evidence/before-crash.txt"
pid=$(cat "$RUN/daemon.pid")
pkill -KILL -P "$pid" 2>/dev/null || true
kill -KILL "$pid" 2>/dev/null || true
rm -f "$RUN/daemon.pid"
bash .claude/skills/verify/stop.sh "$RUN" > /dev/null
.claude/skills/verify/launch.sh "$PORT" "$RUN"
wait_for "q \"SELECT 1 FROM goal_rounds WHERE id = '$ROUND' AND ended_at IS NOT NULL\"" 'the restarted round to end'
OUTCOME=$(q "SELECT outcome FROM goal_rounds WHERE id = '$ROUND'")
QUESTIONS=$(q "SELECT text FROM goal_questions WHERE goal_id = '$GOAL'")
printf 'outcome=%s\nquestions=%s\n' "$OUTCOME" "$QUESTIONS" | tee "$RUN/evidence/goal-round-restart.txt"
[ "$OUTCOME" = ask ] || { echo "FAIL the restarted round ended with '$OUTCOME', not ask"; exit 1; }
[ "$QUESTIONS" = 'Which city do we sell in first?' ] || { echo 'FAIL the restart wrote a question other than the round ask'; exit 1; }
echo "PASS a round cut off by a daemon crash resumed after restart, asked the human and closed with outcome ask; the startup sweep left it open. $RUN/evidence/goal-round-restart.txt"
