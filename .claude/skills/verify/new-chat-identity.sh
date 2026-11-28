#!/bin/bash
set -euo pipefail
: "${RUN:?run through with-run.sh}"
PORT=${1:-19446}
export HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT"
trap 'bash .claude/skills/verify/stop.sh "$RUN"' EXIT
bash .claude/skills/verify/launch.sh "$PORT" "$RUN"
bun .claude/skills/verify/rpc.ts rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' > "$RUN/evidence/provider.json"
bun .claude/skills/verify/rpc.ts rpc:settings.global.update \
  '{"updates":{"model":"sonnet","modelProvider":"anthropic","thinkingLevel":"think16k"}}' > "$RUN/evidence/settings.json"
set +e
bun .claude/skills/verify/rpc.ts rpc:session.create '{"workspacePath":"/tmp","title":"No identity"}' > "$RUN/evidence/rpc-no-identity.txt" 2>&1
echo "exit=$?" >> "$RUN/evidence/rpc-no-identity.txt"
set -e
bun .claude/skills/verify/new-chat-identity.mjs "$PORT" "$RUN"
