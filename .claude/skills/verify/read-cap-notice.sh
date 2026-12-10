#!/bin/bash
# Usage: VERIFY_MOCK_PORT=<port> with-run.sh bash .claude/skills/verify/read-cap-notice.sh <port> <evidence-dir>
set -euo pipefail
PORT=${1:?usage: read-cap-notice.sh <port> <evidence-dir>}
EVIDENCE=${2:?usage: read-cap-notice.sh <port> <evidence-dir>}
: "${RUN:?run under with-run.sh}"
VERIFY=.claude/skills/verify
mkdir -p "$EVIDENCE" "$RUN/workspace"
trap '"$VERIFY/stop.sh" "$RUN"; cp "$RUN/mock-api.log" "$EVIDENCE/model-saw.log" 2>/dev/null || true' EXIT
VERIFY_MOCK=read-cap-notice-api.ts "$VERIFY/launch.sh" "$PORT" "$RUN"
export VERIFY_PORT=$PORT HYPERNEO_DATA_DIR="$RUN/data"
bun "$VERIFY/rpc.ts" rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' > /dev/null
seq -f 'log line %g' 11893 > "$RUN/workspace/long.log"
seq -f 'log line %g' 20 > "$RUN/workspace/short.log"
SESSION=$(bun "$VERIFY/rpc.ts" rpc:session.create \
  "{\"workspacePath\":\"$RUN/workspace\",\"worktreeMode\":\"direct\",\"title\":\"Read cap\",\"config\":{\"provider\":\"anthropic\",\"model\":\"sonnet\",\"thinkingLevel\":\"off\"}}" |
  jq -er .reply.sessionId)

turn=0
failed=0
check() {
  local label=$1 want=$2 last=$3 input=$4 seen got=absent
  turn=$((turn + 1))
  bun "$VERIFY/rpc.ts" rpc:message.send \
    "$(jq -nc --arg s "$SESSION" --arg c "CALL Read $input" '{sessionId:$s,content:$c}')" > /dev/null
  for _ in $(seq 1 90); do
    [ "$(grep -c '^MODEL SAW ' "$RUN/mock-api.log" || true)" -ge "$turn" ] && break
    sleep 1
  done
  seen=$(grep '^MODEL SAW ' "$RUN/mock-api.log" | sed -n "${turn}p")
  if [[ "$seen" != *"log line $last"* ]]; then
    echo "FAIL $label: the model never saw line $last"
    failed=1
    return
  fi
  [[ "$seen" == *'HyperNeo caps each Read at 1000 lines'*'offset 1001'* ]] && got=present
  if [ "$got" = "$want" ]; then echo "PASS $label: notice $got"; else
    echo "FAIL $label: notice $got, want $want"
    failed=1
  fi
}
check 'long file, no limit' present 1000 "{\"file_path\":\"$RUN/workspace/long.log\"}"
check 'short file' absent 20 "{\"file_path\":\"$RUN/workspace/short.log\"}"
check 'long file, limit 50' absent 50 "{\"file_path\":\"$RUN/workspace/long.log\",\"limit\":50}"
exit "$failed"
