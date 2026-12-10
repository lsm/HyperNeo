#!/bin/bash
set -euo pipefail
RUN=${1:?usage: seed-ledger.sh <run-dir>}
DB="$RUN/data/daemon.db"
ROOT=$(sqlite3 -readonly "$DB" "SELECT session_id FROM neo_session_bindings WHERE kind = 'neo' AND concern_id IS NULL")
[ -n "$ROOT" ] || { echo "open root Neo first: rpc.ts neo.open '{}'"; exit 1; }
NOW_MS=$(($(date +%s) * 1000))
ROWS=""
for n in $(seq 100 219); do
  ROWS="$ROWS INSERT INTO pack_coding_pr_ledger (repo, number, title, branch, head, state, state_since, read_at)
    VALUES ('verify-test/demo', $n, 'Older PR $n', 'b$n', 'h$n', 'waiting_review', $((NOW_MS - 1000000 + n)), $NOW_MS);"
done
sqlite3 -cmd '.timeout 5000' "$DB" "INSERT OR REPLACE INTO neo_pack_preferences
  (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
  VALUES ('coding', 'global', '', 'watchedRepos', '[\"verify-test/demo\"]', 'upgrade', $NOW_MS);
INSERT INTO neo_concerns (id, title, summary, context, revision, created_at, updated_at)
  VALUES ('project:demo', 'demo', 'Project: demo', '', 1, $NOW_MS, $NOW_MS);
INSERT INTO neo_project_workspaces (alias, project_id)
  VALUES ('repository:github.com/verify-test/demo', 'project:demo');
INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
  VALUES ('ask-ledger', '$ROOT', 'Ship the loader fix', 'Ship the loader fix', 'open', $NOW_MS, $NOW_MS);
INSERT INTO neo_todos (id, matter_id, position, title, done_when, check_json, state, created_at, updated_at, started_at)
  VALUES ('todo-ledger', 'ask-ledger', 1, 'Fix the loader', 'PR merged', '{\"pack\":\"coding\",\"kind\":\"pr_merged\",\"params\":{\"urls\":[\"https://github.com/verify-test/demo/pull/8\"]}}', 'doing', $NOW_MS, $NOW_MS, $NOW_MS);
INSERT INTO pack_coding_todo_prs (todo_id, prs_json, read_at)
  VALUES ('todo-ledger', '[{\"url\":\"https://github.com/verify-test/demo/pull/8\",\"state\":\"OPEN\",\"checks\":\"passing\",\"review\":\"approved\"}]', $NOW_MS);
INSERT INTO pack_coding_pr_ledger (repo, number, title, branch, head, state, state_since, owner, read_at)
  VALUES ('verify-test/demo', 8, 'Fix the loader', 'fix-loader', 'aaa111', 'approved_green', $NOW_MS,
    '{\"adapter\":\"hyperneo\",\"id\":\"worker-1\"}', $NOW_MS);
$ROWS"
echo "seeded todo-ledger claiming verify-test/demo#8, newer than 120 other open PRs"
