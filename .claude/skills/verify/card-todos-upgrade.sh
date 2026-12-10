#!/bin/bash
# card-todos-upgrade.sh — a database written before cards listed their todos is
# upgraded by a daemon start, and an approved todo under an ask-level question
# is still held afterwards.
#
# Usage: .claude/skills/verify/with-run.sh bash -c \
#   '.claude/skills/verify/card-todos-upgrade.sh "$RUN" 9367'
set -euo pipefail
RUN=${1:?usage: card-todos-upgrade.sh <run-dir> [port]}
PORT=${2:-9367}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"
export HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT"
trap '"$HERE/stop.sh" "$RUN" >/dev/null 2>&1 || true' EXIT

"$HERE/launch.sh" "$PORT" "$RUN"
bun "$HERE/rpc.ts" neo.open '{}' >/dev/null
ROOT=$(sqlite3 -readonly "$DB" "SELECT session_id FROM neo_session_bindings WHERE kind = 'neo' AND concern_id IS NULL")
"$HERE/stop.sh" "$RUN"

NOW=$(($(date +%s) * 1000))
TARGET="{\"verb\":\"start\",\"adapter\":\"hyperneo\",\"place\":{\"machine\":\"local\",\"name\":\"Fixture\",\"folder\":\"$RUN/home\"}}"
bun "$HERE/card-todos-legacy-schema.ts" "$DB"
sqlite3 "$DB" "
ALTER TABLE neo_todos RENAME COLUMN matter_id TO ask_id;
ALTER TABLE neo_questions RENAME COLUMN matter_id TO ask_id;
ALTER TABLE neo_card_search_content RENAME COLUMN matter_id TO ask_id;
ALTER TABLE neo_ask_inputs RENAME COLUMN matter_id TO ask_id;
ALTER TABLE work_started_sessions RENAME COLUMN matter_id TO ask_id;
INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at) VALUES
  ('ask-held', '$ROOT', 'Held', 'Held', 'open', $NOW, $NOW),
  ('ask-free', '$ROOT', 'Free', 'Free', 'open', $NOW, $NOW),
  ('ask-start', '$ROOT', 'Start', 'Start', 'open', $NOW, $NOW),
  ('ask-old', '$ROOT', 'Old', 'Old', 'open', $NOW, $NOW),
  ('ask-settled', '$ROOT', 'Settled', 'Settled', 'done', $NOW, $NOW);
INSERT INTO neo_todos (id, ask_id, position, title, done_when, state, started_at, approved_at, created_at, updated_at) VALUES
  ('old-started', 'ask-old', 1, 'Old started step', 'Seen', 'closed_unverified', $NOW, $NOW, $NOW, $NOW),
  ('old-unstarted', 'ask-old', 2, 'Old unstarted step', 'Seen', 'closed_unverified', NULL, $NOW, $NOW, $NOW);
INSERT INTO neo_todos (id, ask_id, position, title, done_when, state, reason, started_at, approved_at, created_at, updated_at) VALUES
  ('old-failed', 'ask-old', 3, 'Old failed step', 'Seen', 'failed', 'Worker died', $NOW, $NOW, $NOW, $NOW),
  ('settled-failed', 'ask-settled', 1, 'Settled failed step', 'Seen', 'failed', 'CI red', $NOW, $NOW, $NOW, $NOW);
INSERT INTO neo_todos (id, ask_id, position, title, done_when, instruction, state, blocked_by, approved_at, created_at, updated_at) VALUES
  ('held', 'ask-held', 1, 'Held step', 'Seen', 'Do it', 'todo', NULL, $NOW, $NOW, $NOW),
  ('free', 'ask-free', 1, 'Free step', 'Seen', 'Do it', 'todo', NULL, $NOW, $NOW, $NOW),
  ('waiting', 'ask-start', 1, 'Waiting step', 'Seen', 'Do it', 'blocked', 'question', NULL, $NOW, $NOW);
INSERT INTO neo_todo_sessions (todo_id, target) VALUES
  ('held', '$TARGET'), ('free', '$TARGET');
INSERT INTO neo_questions (id, ask_id, text, kind, created_at) VALUES
  ('q-ask', 'ask-held', 'Which release?', 'reply', $NOW);
INSERT INTO neo_questions (id, ask_id, text, kind, todo_id, created_at) VALUES
  ('q-one', 'ask-start', 'Is this the right step?', 'reply', 'waiting', $NOW);
ALTER TABLE neo_questions ADD COLUMN start_todos TEXT;
INSERT INTO neo_questions (id, ask_id, text, kind, start_todos, created_at) VALUES
  ('q-start', 'ask-start', 'Start this?', 'start', '[\"waiting\"]', $NOW);
ALTER TABLE neo_questions DROP COLUMN todos;
CREATE VIEW neo_asks AS SELECT * FROM neo_matters;
DELETE FROM migration_markers WHERE key IN ('migration_502', 'migration_513', 'migration_514', 'migration_524', 'migration_564', 'migration_574');"
[ "$(sqlite3 -readonly "$DB" "SELECT count(*) FROM pragma_table_info('neo_questions') WHERE name = 'todos'")" = 0 ]
echo "seeded legacy cards: no todos column, migration 502 marker removed"

"$HERE/launch.sh" "$PORT" "$RUN"
sqlite3 "$DB" "DROP VIEW neo_asks"
lists=$(sqlite3 -readonly "$DB" "SELECT id || '=' || todos FROM neo_questions WHERE id IN ('q-ask', 'q-one', 'q-start') ORDER BY id" | tr '\n' ' ')
echo "after upgrade: $lists"
[ "$(sqlite3 -readonly "$DB" "SELECT count(*) FROM pragma_table_info('neo_questions') WHERE name = 'start_todos'")" = 0 ]
echo "the upgrade dropped start_todos after copying it into todos"
[ "$lists" = 'q-ask=["held"] q-one=["waiting"] q-start=["waiting"] ' ]
read=$(bun "$HERE/rpc.ts" neo.question.get '{"questionId":"q-ask"}' 2>&1 || true)
echo "$read" | tr -d '\n ' | grep -q '"ok":true,"question":{"id":"q-ask".*"state":"open"'
echo "the upgraded card reads through neo.question.get"
old=$(sqlite3 -readonly "$DB" "SELECT id || '=' || state || '/' || COALESCE(blocked_by, '-') || '/' || COALESCE(blocked_reason, '-') FROM neo_todos WHERE matter_id = 'ask-old' ORDER BY id" | tr '\n' ' ')
echo "old closed unverified and failed rows after upgrade: $old"
[ "$old" = 'old-failed=blocked/failure/Worker died old-started=done/-/- old-unstarted=removed/-/- ' ]
settled=$(sqlite3 -readonly "$DB" "SELECT state || '/' || reason FROM neo_todos WHERE id = 'settled-failed'")
echo "old failed row in a settled ask after upgrade: $settled"
[ "$settled" = 'removed/CI red' ]
bun "$HERE/rpc.ts" neo.matter.read '{"matterId":"ask-old"}' 2>&1 | tr -d '\n ' | grep -q '"id":"old-started"'
bun "$HERE/rpc.ts" neo.matter.read '{"matterId":"ask-settled"}' 2>&1 | tr -d '\n ' | grep -q '"id":"settled-failed"'
echo "the ask with rewritten rows reads through neo.matter.read"

state() { sqlite3 -readonly "$DB" "SELECT state || '/' || COALESCE(blocked_by, '-') || '/' || CASE WHEN started_at IS NULL THEN 'unstarted' ELSE 'started' END FROM neo_todos WHERE id = '$1'"; }
for _ in $(seq 1 90); do
  case "$(state free)" in */started) break ;; esac
  sleep 2
done
echo "held: $(state held)   free: $(state free)"
case "$(state free)" in */started) ;; *) echo "the todo with no card never started, so the hold is not shown"; exit 1 ;; esac
case "$(state held)" in */unstarted) ;; *) echo "the approved todo under the ask-level question started"; exit 1 ;; esac
echo "PASS: cards list their todos after the upgrade; the approved todo under the ask-level question is still held"
