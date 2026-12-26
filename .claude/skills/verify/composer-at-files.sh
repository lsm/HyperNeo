#!/bin/bash
# Usage: with-run.sh composer-at-files.sh <fresh-absolute-evidence-dir> [port]
set -euo pipefail
: "${RUN:?run this through with-run.sh}"
EVIDENCE=${1:?pass an evidence directory}
PORT=${2:-9327}
export VERIFY_PORT=$PORT VERIFY_WORKSPACE="$RUN/workspace" HYPERNEO_DATA_DIR="$RUN/data"
mkdir -p "$VERIFY_WORKSPACE/src" "$EVIDENCE"
echo 'synthetic note body' > "$VERIFY_WORKSPACE/src/first-note.md"
trap 'bash .claude/skills/verify/stop.sh "$RUN"' EXIT
bash .claude/skills/verify/launch.sh "$PORT" "$RUN"
bun .claude/skills/verify/rpc.ts rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
bun .claude/skills/verify/rpc.ts rpc:settings.global.update \
  '{"updates":{"model":"sonnet","modelProvider":"anthropic","thinkingLevel":"medium"}}' >/dev/null
node .claude/skills/verify/composer-at-files.mjs "$PORT" "$RUN" "$EVIDENCE"
