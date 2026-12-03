#!/bin/bash
set -euo pipefail
RUN=${1:?usage: VERIFY_PORT=<port> session-goal.sh <run-dir>}
cd "$(dirname "$0")/../../.."
ROOT=$(sqlite3 -readonly "$RUN/data/daemon.db" "SELECT session_id FROM neo_session_bindings WHERE kind = 'neo' AND concern_id IS NULL")
[ -n "$ROOT" ] || { echo "open root Neo first: rpc.ts neo.open '{}'"; exit 1; }
rpc() { bun .claude/skills/verify/rpc.ts "$@"; }
ROUND_SETTINGS='"planner":{"provider":"anthropic","model":"sonnet","effort":"off"},"sink":{"id":"neo.todo","settings":{}}'
rpc goal.session.create "{\"ownerSessionId\":\"$ROOT\",\"title\":\"Grow OAP\",$ROUND_SETTINGS}" > "$RUN/evidence/goal-refused.json"
rpc goal.session.create "{\"ownerSessionId\":\"$ROOT\",\"title\":\"Grow OAP\",$ROUND_SETTINGS,\"doneTest\":\"Three outside projects run an OAP adapter\",\"mandateRef\":\"mandate.md#oap-adoption\"}" > "$RUN/evidence/goal-create.json"
GOAL=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['reply']['goal']['id'])" "$RUN/evidence/goal-create.json")
rpc goal.session.update "{\"ownerSessionId\":\"$ROOT\",\"goalId\":\"$GOAL\",\"progress\":40}" > "$RUN/evidence/goal-update.json"
rpc goal.session.list "{\"ownerSessionId\":\"$ROOT\"}" > "$RUN/evidence/goal-list.json"
sqlite3 "$RUN/data/daemon.db" "INSERT INTO goal_journal (id, goal_id, run_id, session_id, done, effect, evidence, worked, created_at) VALUES ('legacy-1', '$GOAL', 'run-1', '$ROOT', 'Opened the adapter guide PR', 'Three projects asked for it', '[]', 'Answering adopters in their issues', 1)"
rpc goal.journal.list "{\"ownerSessionId\":\"$ROOT\",\"goalId\":\"$GOAL\"}" > "$RUN/evidence/goal-journal.json"
sqlite3 -readonly "$RUN/data/daemon.db" "SELECT event_type, source FROM space_goal_events WHERE goal_id = '$GOAL' ORDER BY rowid" | tee "$RUN/evidence/goal-events.txt"
