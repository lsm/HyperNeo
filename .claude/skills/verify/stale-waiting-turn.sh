#!/bin/bash
# stale-waiting-turn.sh — prove work.stop retires a turn stuck on a confirmation.
#
# Usage: .claude/skills/verify/with-run.sh .claude/skills/verify/stale-waiting-turn.sh <port>
#
# Creates a HyperNeo session, stops the daemon, and records the session as
# waiting on an in-app confirmation (as a restart days later leaves it). After
# relaunch, archive must refuse the live turn, work.stop must stop it without
# answering the confirmation, and archive must then succeed.
set -euo pipefail
PORT=${1:?port}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"
FOLDER="$RUN/work"
mkdir -p "$FOLDER"
trap '"$HERE/stop.sh" "$RUN" >/dev/null 2>&1 || true' EXIT
export HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT=$PORT
rpc() { bun "$HERE/rpc.ts" "$@"; }
field() { bun -e "const r=JSON.parse(await Bun.stdin.text()).reply; console.log(JSON.stringify($1))"; }

"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
created=$(rpc rpc:session.create "{\"workspacePath\":\"$FOLDER\",\"worktreeMode\":\"direct\",\"config\":{\"provider\":\"anthropic\",\"model\":\"sonnet\",\"thinkingLevel\":\"off\"}}" | field 'r')
ID=$(printf '%s' "$created" | bun -e 'console.log(JSON.parse(await Bun.stdin.text())?.sessionId ?? "")')
[ -n "$ID" ] || { echo "FAIL: no session created: $created" >&2; exit 1; }
"$HERE/stop.sh" "$RUN"

QUESTION='{"status":"waiting_for_input","pendingQuestion":{"toolUseId":"confirm_verify","questions":[{"question":"Turn on the plugin?","header":"Plugins","options":[{"label":"Not now","description":""},{"label":"Turn it on","description":""}],"multiSelect":false}],"askedAt":1,"inputOrigin":null}}'
sqlite3 "$DB" "UPDATE sessions SET processing_state = '$QUESTION' WHERE id = '$ID'"
messages_before=$(sqlite3 -readonly "$DB" "SELECT count(*) FROM sdk_messages WHERE session_id = '$ID'")

"$HERE/launch.sh" "$PORT" "$RUN" >/dev/null
ref="{\"ref\":{\"adapter\":\"hyperneo\",\"id\":\"$ID\"}}"
first=$(rpc neo.session.archive "$ref" | field 'r')
echo "archive before stop: $first"
stop=$(rpc work.stop "$ref" | field 'r')
echo "work.stop: $stop"
state=$(sqlite3 -readonly "$DB" "SELECT json_extract(processing_state, '\$.status') FROM sessions WHERE id = '$ID'")
echo "processing after stop: $state"
second=$(rpc neo.session.archive "$ref" | field 'r')
echo "archive after stop: $second"
status=$(sqlite3 -readonly "$DB" "SELECT status FROM sessions WHERE id = '$ID'")
messages_after=$(sqlite3 -readonly "$DB" "SELECT count(*) FROM sdk_messages WHERE session_id = '$ID'")
echo "session status: $status; transcript messages: $messages_before -> $messages_after"

case "$first" in *'"busy"'*) ;; *) echo "FAIL: archive did not refuse the live turn" >&2; exit 1 ;; esac
case "$stop" in *'"stopped":true'*) ;; *) echo "FAIL: work.stop did not stop the waiting turn" >&2; exit 1 ;; esac
[ "$state" = idle ] || [ "$state" = interrupted ] || { echo "FAIL: turn still $state" >&2; exit 1; }
case "$second" in *'"archived":true'*) ;; *) echo "FAIL: archive refused after stop" >&2; exit 1 ;; esac
[ "$status" = archived ] || { echo "FAIL: session row not archived" >&2; exit 1; }
[ "$messages_before" = "$messages_after" ] || { echo "FAIL: stop wrote an answer" >&2; exit 1; }
echo "PASS: work.stop retired the waiting turn without answering it; archive succeeded"
