#!/bin/bash
set -euo pipefail
PORT=${1:?usage: neo-memory-worker-brief.sh <port> <run-dir> <proof-out> <a|b>}
RUN=${2:?run directory required}
PROOF=${3:?proof output required}
case ${4:?probe required} in
  a)
    title='Review the relay design'
    instruction='Have Codex and Kimi review the complete relay design documents.'
    expected_memory=1
    ;;
  b)
    title='Memory brief probe'
    instruction='Copy this one line exactly: Zorblax quintavel frumbish'
    expected_memory=0
    ;;
  *) exit 64 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd)
FIXTURE="$HERE/../../../packages/daemon/tests/fixtures/copilot-sdk.ts"
mkdir -p "$RUN/bin" "$RUN/copilot" "$RUN/home" "$RUN/runtime"
printf '[]\n' > "$RUN/home/copilot-list.json"
printf '#!/usr/bin/env bun\nprocess.argv.push("--production-version");\nawait import(%s);\n' \
  "$(jq -Rn --arg file "$FIXTURE" '$file')" > "$RUN/bin/copilot"
chmod 700 "$RUN/bin/copilot"
export VERIFY_COPILOT_CLI_PATH="$RUN/bin/copilot"
cleanup() {
  local status=$? pids pid alive=0
  trap '' INT TERM
  pids=$(
    for name in daemon mock-api; do
      if [ -f "$RUN/$name.pid" ]; then cat "$RUN/$name.pid"; fi
    done
    for log in "$RUN/home/calls.jsonl" "$RUN/copilot/calls.jsonl"; do
      if [ -f "$log" ]; then jq -r '.pid' "$log"; fi
    done
  )
  bash "$HERE/stop.sh" "$RUN" || status=1
  for pid in $(sort -nu <<< "$pids"); do
    if kill -0 "$pid" 2>/dev/null; then alive=$((alive + 1)); fi
  done
  printf 'Proof processes still running: %s\n' "$alive"
  if [ "$alive" -ne 0 ]; then status=1; touch "$RUN/.preserve-run"; fi
  printf 'Proof exit: %s\n' "$status"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Enable the daemon's structured log inside the launcher's scrubbed environment.
printf '#!/bin/bash\nif [[ $1 == run && $2 == packages/cli/main.ts ]]; then\n  export HYPERNEO_LOG_FILE="$HYPERNEO_DATA_DIR/worker-brief.jsonl"\nfi\nexec %q --no-env-file "$@"\n' \
  "$(command -v bun)" > "$RUN/runtime/bun"
chmod 700 "$RUN/runtime/bun"
PATH="$RUN/runtime:$PATH" bash "$HERE/launch.sh" "$PORT" "$RUN"
rpc() {
  env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test VERIFY_PORT="$PORT" \
    HYPERNEO_DATA_DIR="$RUN/data" bun --no-env-file "$HERE/rpc.ts" "$@"
}
root=$(rpc neo.open '{}' | jq -er '.reply.sessionId | select(length > 0)')
DB="$RUN/data/daemon.db"
now=$(($(date +%s) * 1000))
input=$(uuidgen | tr A-Z a-z)
folder="$RUN/copilot"
sqlite3 "$DB" <<SQL
.timeout 5000
INSERT INTO neo_memories (key, content, created_at, updated_at) VALUES
  ('relay-design-review-routing', 'Codex and Kimi review the complete relay design documents.', $now, $now),
  ('memory-injection-budget', 'Give memory injection enough time to finish.', $now, $now),
  ('worker-brief-guidance', 'Give each worker a short brief with the task and its acceptance criteria.', $now, $now),
  ('reviewer-guidance', 'Put test instructions on a separate line in the review brief.', $now, $now);
INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
  VALUES ('ask-verify-memory', '${root//\'/\'\'}', 'Daemon tests', 'Fix the loader', 'open', $now, $now);
INSERT INTO neo_todos (id, matter_id, position, title, done_when, check_json, state, created_at, updated_at)
  VALUES ('todo-verify-memory', 'ask-verify-memory', 0, '$title', 'The evidence file exists.',
    json_object('pack', 'core', 'kind', 'evidence', 'params', json_object('path', '$RUN/evidence/result')), 'todo', $now, $now);
INSERT INTO neo_conversation_asks (conversation_id, request_id, payload_json, created_at)
  SELECT id, '$input', json_object('conversationId', id, 'requestId', '$input',
    'askOrigin', json_object('sessionId', '${root//\'/\'\'}', 'messageId', '$input'),
    'content', json_array(json_object('type', 'text', 'text', 'Run the worker in ${folder//\'/\'\'}'))),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM neo_conversation;
SQL
rpc neo.todo.edit "$(jq -n --arg machine "$(hostname)" --arg folder "$folder" --arg instruction "$instruction" '{
    todoId: "todo-verify-memory", instruction: $instruction,
    target: {verb: "start", adapter: "copilot-cli", model: "synthetic-effort-model", effort: "high",
      place: {machine: $machine, folder: $folder, name: "Synthetic project"}}
  }')" > "$RUN/evidence/todo-edit.json"
jq -e '.reply.ok == true and .reply.todo.state == "doing"' "$RUN/evidence/todo-edit.json" >/dev/null || {
  jq '.error // .reply.error // .reply.reason // .reply.todo' "$RUN/evidence/todo-edit.json" >&2
  exit 1
}

calls="$folder/calls.jsonl"
capture="$RUN/evidence/first-worker-request.jsonl"
for _ in $(seq 1 60); do
  if [ -f "$calls" ] && grep -m 1 '"method":"session.send"' "$calls" > "$capture"; then break; fi
  sleep 1
done
[ -s "$capture" ] || { echo 'Captured worker sends: 0'; exit 1; }
touch "$RUN/.preserve-run"
cp "$capture" "$PROOF"
rm "$RUN/.preserve-run"
check_count() {
  printf '%s: %s (expected %s)\n' "$1" "$2" "$3"
  if [ "$2" != "$3" ]; then failed=1; fi
}
failed=0
prompt_count() { jq --arg text "$1" 'if .params.prompt | contains($text) then 1 else 0 end' "$PROOF"; }
check_count 'Todo dispatch markers' "$(prompt_count 'Todo dispatch:')" 1
check_count 'Probe instruction' "$(prompt_count "$instruction")" 1
check_count 'Memory block' "$(prompt_count "Neo's saved memories that may apply to this task:")" "$expected_memory"
check_count 'Relay design memory' "$(prompt_count '- relay-design-review-routing:')" "$expected_memory"
for key in memory-injection-budget worker-brief-guidance reviewer-guidance; do
  check_count "Unrelated memory $key" "$(prompt_count "- $key:")" 0
done
check_count 'Memory read hints' "$(prompt_count 'memory.read')" 0
check_count 'Fixture requests with a provider key' \
  "$(jq -s 'map(select(.secretPresent != false)) | length' "$RUN/home/calls.jsonl" "$calls")" 0
check_count 'Stored provider credentials' \
  "$(sqlite3 -readonly "$DB" 'SELECT count(*) FROM provider_credentials;')" 0
check_count 'Memory injection events' \
  "$(jq -s 'map(select(.message == "neo_memory.injection_vector")) | length' "$RUN/data/worker-brief.jsonl")" 1
if [ "$failed" != 0 ]; then
  jq -c 'select(.message == "Worker brief memory lookup failed")' "$RUN/data/worker-brief.jsonl" >&2
fi
exit "$failed"
