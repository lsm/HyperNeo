#!/bin/bash
set -euo pipefail
PORT=${1:?usage: work-start-permission-mode.sh <port> [run-dir]}
RUN=${2:-$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX")}
HERE=$(cd "$(dirname "$0")" && pwd)
FIXTURE="$HERE/../../../packages/daemon/tests/fixtures/claude-b1-cli.ts"
mkdir -p "$RUN/bin" "$RUN/evidence" "$RUN/workspace" "$RUN/home/.claude"
printf '#!/usr/bin/env bun\nawait import(%s);\n' "\"$FIXTURE\"" > "$RUN/bin/claude"
printf '#!/usr/bin/env bun\nprocess.argv.push("--synthetic-desktop-import");\nawait import(%s);\n' "\"$FIXTURE\"" > "$RUN/bin/script"
COPILOT_FIXTURE="$HERE/../../../packages/daemon/tests/fixtures/copilot-sdk.ts"
printf '#!/usr/bin/env bun\nprocess.argv.push("--production-version");\nawait import(%s);\n' "\"$COPILOT_FIXTURE\"" > "$RUN/bin/copilot"
chmod 700 "$RUN/bin/claude" "$RUN/bin/script" "$RUN/bin/copilot"
mkdir -p "$RUN/copilot"
export VERIFY_COPILOT_CLI_PATH="$RUN/bin/copilot"
RC=$(uuidgen | tr 'A-Z' 'a-z')
BRIEF=$(cd "$HERE/../../.." && bun -e "import { CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF } from './packages/prompts/src/mod.ts'; process.stdout.write(CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF)")
HELPER_TITLE=$(cd "$HERE/../../.." && VERIFY_HELPER_ID="$RC" bun -e "import { desktopHelperTitle } from './packages/daemon/src/lib/drivers/claude-remote-control.ts'; process.stdout.write(desktopHelperTitle(process.env.VERIFY_HELPER_ID))")
NATIVE_PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin"
(cd "$RUN/workspace" && env -i HOME="$RUN/home" PATH="$NATIVE_PATH" \
  claude -p --session-id "$RC" -n "$HELPER_TITLE" --permission-mode bypassPermissions -- "$BRIEF")
(cd "$RUN/workspace" && env -i HOME="$RUN/home" PATH="$NATIVE_PATH" \
  script -q /dev/null claude --desktop --resume "$RC")
trap '"$HERE/stop.sh" "$RUN"' EXIT
"$HERE/launch.sh" "$PORT" "$RUN"
export HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT"
bun "$HERE/rpc.ts" rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
bun "$HERE/rpc.ts" rpc:models.list '{"forceRefresh":true}' >/dev/null
start() {
  bun "$HERE/rpc.ts" work.start "$(printf '{"adapter":"%s","place":{"machine":"%s","folder":"%s","name":"Synthetic project"},"title":"%s","provider":"anthropic","model":"claude-haiku-5-5","effort":"low","permissionMode":"%s","message":"Synthetic task"}' \
    "$1" "$(hostname)" "$RUN/workspace" "$2" "$3")" > "$RUN/evidence/$2.json" || true
}
start claude-desktop desktop-bypass bypassPermissions
start claude-code code-accept-edits acceptEdits
start hyperneo hyperneo-accept-edits acceptEdits
start hyperneo hyperneo-auto auto
copilot_start() {
  bun "$HERE/rpc.ts" work.start "$(printf '{"adapter":"copilot-cli","place":{"machine":"%s","folder":"%s","name":"Synthetic project"},"title":"%s","model":"synthetic-effort-model","effort":"high","permissionMode":"%s",%s"message":"settled"}' \
    "$(hostname)" "$RUN/copilot" "$1" "$2" "$3")" > "$RUN/evidence/$1.json" || true
}
copilot_start copilot-bypass bypassPermissions ''
copilot_start copilot-auto auto ''
copilot_start copilot-desktop-default default '"copilotClient":"desktop",'
cp "$RUN/copilot/calls.jsonl" "$RUN/evidence/copilot-calls.jsonl" 2>/dev/null || echo > "$RUN/evidence/copilot-calls.jsonl"
SESSION=$(bun -e "const r = await Bun.file('$RUN/evidence/hyperneo-accept-edits.json').json(); process.stdout.write(r.reply?.value?.ref?.id ?? '')")
echo '{}' > "$RUN/evidence/hyperneo-session.json"
if [ -n "$SESSION" ]; then
  bun "$HERE/rpc.ts" rpc:session.get "{\"sessionId\":\"$SESSION\"}" > "$RUN/evidence/hyperneo-session.json"
fi
grep '"kind":"\(prepare\|background\)"' "$RUN/evidence/native-events.jsonl" > "$RUN/evidence/launch-args.jsonl"
bun "$HERE/work-start-permission-mode-check.ts" "$RUN/evidence"
