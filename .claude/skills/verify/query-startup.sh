#!/bin/bash
# Usage: query-startup.sh <port> <run-dir>
set -euo pipefail
PORT=${1:?usage: query-startup.sh <port> <run-dir>}
RUN=${2:?usage: query-startup.sh <port> <run-dir>}
cd "$(dirname "$0")/../../.."
export HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT"
rpc() { bun .claude/skills/verify/rpc.ts "$@"; }
count() { sqlite3 -readonly "$RUN/data/daemon.db" "SELECT count(*) FROM sdk_messages WHERE session_id='$SESSION' AND message_type='$1'"; }
rpc rpc:providers.create '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
SESSION=$(rpc rpc:session.create '{"config":{"provider":"anthropic","model":"sonnet","thinkingLevel":"off"},"workspacePath":"/tmp","title":"Startup"}' | sed -n 's/.*"sessionId": "\([^"]*\)".*/\1/p' | head -1)
for turn in 1 2; do
  rpc rpc:message.send "{\"sessionId\":\"$SESSION\",\"content\":\"hello $turn\"}" >/dev/null
  for _ in $(seq 1 90); do [ "$(count result)" -ge "$turn" ] && break; sleep 1; done
  echo "turn $turn: results=$(count result) replies=$(count assistant)"
  [ "$(count result)" -ge "$turn" ] && [ "$(count assistant)" -ge "$turn" ] ||
    { echo "FAIL: turn $turn produced no reply"; exit 1; }
done
if grep -E "SDK startup (timeout|liveness)" "$RUN/daemon.log"; then echo "FAIL: startup watchdog fired"; exit 1; fi
echo "PASS: two turns started, watchdog stayed quiet"
