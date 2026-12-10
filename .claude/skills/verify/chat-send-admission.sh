#!/bin/bash
set -euo pipefail
PORT=${1:?usage: chat-send-admission.sh <port> <evidence-dir>}
EVIDENCE=${2:?usage: chat-send-admission.sh <port> <evidence-dir>}
: "${RUN:?run under with-run.sh}"
VERIFY=.claude/skills/verify
mkdir -p "$EVIDENCE"
trap '"$VERIFY/stop.sh" "$RUN"; cp "$RUN/daemon.log" "$EVIDENCE/daemon.log" 2>/dev/null || true' EXIT
"$VERIFY/launch.sh" "$PORT" "$RUN"
export VERIFY_PORT=$PORT HYPERNEO_DATA_DIR="$RUN/data"
bun "$VERIFY/rpc.ts" rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' > /dev/null
mkdir -p "$RUN/workspace"
bun "$VERIFY/rpc.ts" rpc:session.create \
  "{\"workspacePath\":\"$RUN/workspace\",\"worktreeMode\":\"direct\",\"title\":\"Send admission\",\"config\":{\"provider\":\"anthropic\",\"model\":\"haiku\",\"thinkingLevel\":\"off\"}}" \
  > "$RUN/evidence/session.json"
pair=$(bun "$VERIFY/rpc.ts" device.pair.create '{"kind":"human","name":"Synthetic send browser"}')
node "$VERIFY/chat-send-admission-web.mjs" "$PORT" "$RUN" "$EVIDENCE" "$pair"
