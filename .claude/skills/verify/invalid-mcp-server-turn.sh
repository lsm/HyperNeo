#!/bin/bash
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PORT=${1:?usage: invalid-mcp-server-turn.sh <port>}
RUN=$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX")
trap '"$HERE/stop.sh" "$RUN" && rm -rf "$RUN"' EXIT
VERIFY_LOG_LEVEL=warn "$HERE/launch.sh" "$PORT" "$RUN"
export HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT"
rpc() { bun "$HERE/rpc.ts" "$@"; }

rpc rpc:providers.create '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
rpc rpc:mcp.registry.create '{"name":"broken-synthetic","sourceType":"stdio","enabled":true}' >/dev/null
mkdir -p "$RUN/workspace"
created=$(rpc rpc:session.create "{\"config\":{\"provider\":\"anthropic\",\"model\":\"sonnet\",\"thinkingLevel\":\"off\"},\"workspacePath\":\"$RUN/workspace\",\"title\":\"Synthetic\"}")
id=$(printf '%s' "$created" | grep -oE '"sessionId": *"[^"]+"' | head -1 | cut -d'"' -f4)
[ -n "$id" ] || { echo "no session: $created"; exit 1; }
rpc rpc:message.send "{\"sessionId\":\"$id\",\"content\":\"Say hello\"}" >/dev/null

query="SELECT count(*) FROM sdk_messages WHERE session_id='$id' AND message_type='result' AND message_subtype='success'"
results=0
for _ in $(seq 60); do
  results=$(sqlite3 "$RUN/data/daemon.db" "$query")
  [ "$results" -ge 1 ] && break
  sleep 1
done
echo "success results: $results"
[ "$results" -ge 1 ]

grep -F 'Skipping selected MCP server "broken-synthetic": stdio server "broken-synthetic" is missing required field: command' "$RUN/daemon.log" | head -1
state=$(rpc rpc:state.session "{\"sessionId\":\"$id\"}")
printf '%s' "$state" | tr -d ' \n' | grep -oE '"availableCommands":\[[^]]{0,120}|"commands":\[[^]]{0,120}' | head -2
printf '%s' "$state" | tr -d ' \n' | grep -qE '"(availableCommands|commands)":\["'
echo PASS
