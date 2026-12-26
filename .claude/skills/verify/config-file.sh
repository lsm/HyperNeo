#!/bin/bash
# config-file.sh — prove the daemon reads $HYPERNEO_DATA_DIR/config.json.
#
# Usage: with-run.sh .claude/skills/verify/config-file.sh <port>
# Writes a config.json into the fresh run, launches the isolated daemon and
# checks: file values apply (logging.logFile creates the structured log and
# logging.logLevel makes the test-mode daemon print its warnings),
# a CLI flag beats the file (server.port), Space activates from the file,
# and an unknown section warns without stopping startup.
set -euo pipefail
PORT=${1:?usage: config-file.sh <port>}
HERE=$(cd "$(dirname "$0")" && pwd)
: "${RUN:?run inside with-run.sh}"
mkdir -p "$RUN/data" "$RUN/evidence"
LOG="$RUN/evidence/from-config-file.jsonl"
cat > "$RUN/data/config.json" <<JSON
{ "deliveryPolicy": { "messageDeliveryMaxRetries": 13 }, "deliveryTiming": { "operationLockAcquireTimeoutMs": 4500 }, "server": { "port": 1 }, "logging": { "logFile": "$LOG", "logLevel": "info" }, "flags": { "space": true, "workflowConnectors": false }, "spaceEvents": { "externalEventDigestCountCap": 2 }, "server2": {} }
JSON
space_override=${2:-1}
VERIFY_SPACE_FROM_CONFIG="$space_override" "$HERE/launch.sh" "$PORT" "$RUN"
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
check "flag beats file: daemon answers on $PORT" "curl -fs -o /dev/null http://127.0.0.1:$PORT/"
check "file value applies: structured log exists" "[ -s '$LOG' ]"
if [ "$space_override" = empty ]; then
  check "empty override disables Space" "sqlite3 -readonly '$RUN/data/daemon.db' \"SELECT count(*) FROM sqlite_schema WHERE name='space_goals'\" | grep -qx 0"
else
  check "file enables Space" "sqlite3 -readonly '$RUN/data/daemon.db' 'SELECT count(*) FROM space_goals' | grep -qx 0"
fi
if [ "$space_override" = empty ]; then
  check "event settings belong to Space" "[ \$(grep -c 'unsupported section spaceEvents' '$RUN/daemon.log' || true) = 1 ]"
  check "the connector flag belongs to Space" "[ \$(grep -cE '(unsupported|invalid).* flags' '$RUN/daemon.log' || true) = 1 ] && grep -q 'unsupported key flags.workflowConnectors' '$RUN/daemon.log'"
else
  check "flags and event settings accepted" "! grep -E '(unsupported|invalid).* (flags|spaceEvents)' '$RUN/daemon.log'"
fi
check "unknown section warns once" "[ \$(grep -c 'unsupported section server2' '$RUN/daemon.log' || true) = 1 ]"
check "delivery settings accepted" "! grep -q 'unsupported .*delivery' '$RUN/daemon.log'"
sed 's/"messageDeliveryMaxRetries": 13/"messageDeliveryMaxRetries": 17/' "$RUN/data/config.json" > "$RUN/data/updated.json"
mv "$RUN/data/updated.json" "$RUN/data/config.json"
export VERIFY_PORT="$PORT" HYPERNEO_DATA_DIR="$RUN/data"
mkdir -p "$RUN/workspace"
bun "$HERE/rpc.ts" rpc:session.create \
  "{\"workspacePath\":\"$RUN/workspace\",\"worktreeMode\":\"direct\",\"title\":\"Delivery policy\",\"config\":{\"provider\":\"anthropic\",\"model\":\"sonnet\",\"thinkingLevel\":\"off\"}}" > "$RUN/evidence/open.json"
session=$(jq -er '.reply.sessionId' "$RUN/evidence/open.json")
bun "$HERE/rpc.ts" rpc:message.send "{\"sessionId\":\"$session\",\"content\":\"Check delivery policy\"}" 4 > "$RUN/evidence/send.json"
retries=$(sqlite3 -readonly "$RUN/data/daemon.db" "SELECT max_retries FROM job_queue WHERE queue='message_delivery' AND json_extract(payload,'$.sessionId')='$session'")
echo "Delivery retry limit: $retries"
check "delivery keeps the startup retry limit" '[ "$retries" = 13 ]'
db="$RUN/data/daemon.db"
rows=$(sqlite3 -readonly "$db" 'SELECT count(*) FROM daemon_config')
echo "Legacy config rows: $rows"
[ "$rows" = 0 ] || exit 1
"$HERE/stop.sh" "$RUN"
sqlite3 "$db" "INSERT INTO daemon_config VALUES (1, '{ \"dummy\": true }', 42)"
stored=$(sqlite3 -readonly "$db" 'SELECT * FROM daemon_config')
VERIFY_SPACE_FROM_CONFIG="$space_override" "$HERE/launch.sh" "$PORT" "$RUN"
check "restart preserves legacy config" '[ "$(sqlite3 -readonly "$db" "SELECT * FROM daemon_config")" = "$stored" ]'
exit $fail
