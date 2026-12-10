#!/bin/bash
set -euo pipefail
PORT=${1:?usage: neo-worker-permission.sh <port> [run-dir]}
RUN=${2:-$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX")}
HERE=$(cd "$(dirname "$0")" && pwd)
FIXTURE="$HERE/../../../packages/daemon/tests/fixtures/claude-b1-cli.ts"
mkdir -p "$RUN/bin" "$RUN/evidence" "$RUN/workspace" "$RUN/home/.claude"
printf '#!/usr/bin/env bun\nawait import(%s);\n' "\"$FIXTURE\"" > "$RUN/bin/claude"
printf '#!/usr/bin/env bun\nprocess.argv.push("--synthetic-desktop-import");\nawait import(%s);\n' "\"$FIXTURE\"" > "$RUN/bin/script"
chmod 700 "$RUN/bin/claude" "$RUN/bin/script"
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
NODE_PATH="${PLAYWRIGHT_NODE_PATH:-/opt/homebrew/lib/node_modules/@playwright/cli/node_modules}" \
  node "$HERE/neo-worker-permission-view.mjs" "$PORT" "$RUN"
VERIFY_PORT="$PORT" bun "$HERE/rpc.ts" work.start "$(printf '{"adapter":"claude-desktop","place":{"machine":"%s","folder":"%s","name":"Synthetic project"},"title":"P08 synthetic worker","model":"claude-opus-5-5","effort":"medium","message":"Synthetic task"}' "$(hostname)" "$RUN/workspace")" \
  > "$RUN/evidence/work-start.json" || true
grep '"kind":"prepare"' "$RUN/evidence/native-events.jsonl" | tee "$RUN/evidence/prepare-args.jsonl"
grep '"P08 synthetic worker"' "$RUN/evidence/prepare-args.jsonl" | grep -q '"--permission-mode","acceptEdits"'
echo "launcher received --permission-mode acceptEdits; evidence: $RUN/evidence"
