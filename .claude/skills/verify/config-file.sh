#!/bin/bash
# config-file.sh — prove the daemon reads $HYPERNEO_DATA_DIR/config.json.
#
# Usage: with-run.sh .claude/skills/verify/config-file.sh <port>
# Writes a config.json into the fresh run, launches the isolated daemon and
# checks: a file value applies (logging.logFile creates the structured log),
# a CLI flag beats the file (server.port), and a key getConfig does not read yet
# (flags) or an unknown section warns without stopping startup.
set -euo pipefail
PORT=${1:?usage: config-file.sh <port>}
HERE=$(cd "$(dirname "$0")" && pwd)
: "${RUN:?run inside with-run.sh}"
mkdir -p "$RUN/data" "$RUN/evidence"
LOG="$RUN/evidence/from-config-file.jsonl"
cat > "$RUN/data/config.json" <<JSON
{ "deliveryPolicy": { "messageDeliveryMaxRetries": 13 }, "deliveryTiming": { "operationLockAcquireTimeoutMs": 4500 }, "server": { "port": 1 }, "logging": { "logFile": "$LOG" }, "flags": { "space": true }, "server2": {} }
JSON
VERIFY_LOG_LEVEL=info "$HERE/launch.sh" "$PORT" "$RUN"
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
check "flag beats file: daemon answers on $PORT" "curl -fs -o /dev/null http://127.0.0.1:$PORT/"
check "file value applies: structured log exists" "[ -s '$LOG' ]"
check "unread key warns" "grep -q 'unsupported section flags' '$RUN/daemon.log'"
check "unknown section warns once" "[ \$(grep -c 'unsupported section server2' '$RUN/daemon.log' || true) = 1 ]"
check "delivery settings accepted" "! grep -q 'unsupported .*delivery' '$RUN/daemon.log'"
echo '{"deliveryPolicy":{"messageDeliveryMaxRetries":17}}' > "$RUN/data/config.json"
export VERIFY_PORT="$PORT" HYPERNEO_DATA_DIR="$RUN/data"
mkdir -p "$RUN/workspace"
bun "$HERE/rpc.ts" rpc:session.create \
  "{\"workspacePath\":\"$RUN/workspace\",\"worktreeMode\":\"direct\",\"title\":\"Delivery policy\",\"config\":{\"provider\":\"anthropic\",\"model\":\"sonnet\",\"thinkingLevel\":\"off\"}}" > "$RUN/evidence/open.json"
session=$(jq -er '.reply.sessionId' "$RUN/evidence/open.json")
bun "$HERE/rpc.ts" rpc:message.send "{\"sessionId\":\"$session\",\"content\":\"Check delivery policy\"}" 4 > "$RUN/evidence/send.json"
retries=$(sqlite3 -readonly "$RUN/data/daemon.db" "SELECT max_retries FROM job_queue WHERE queue='message_delivery' AND json_extract(payload,'$.sessionId')='$session'")
echo "Delivery retry limit: $retries"
check "delivery keeps the startup retry limit" '[ "$retries" = 13 ]'
exit $fail
