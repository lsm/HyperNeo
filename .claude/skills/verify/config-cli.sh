#!/bin/bash
# config-cli.sh — prove `hyperneo config show` and `config migrate` on a throwaway data dir.
#
# Usage: .claude/skills/verify/config-cli.sh
# Runs the real CLI with a clean env (no provider keys) and a temp HYPERNEO_DATA_DIR,
# so the real ~/.hyperneo/config.json is never read or written.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT
echo '{"server":{"maxSessions":4},"other":true}' > "$DIR/config.json"
cli() { env -i PATH="$PATH" HOME="$DIR/home" NODE_ENV=test HYPERNEO_DATA_DIR="$DIR" "$@" bun "$ROOT/packages/cli/main.ts" config "${CMD[@]}"; }
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
CMD=(show --host 0.0.0.0); SHOW=$(cli HYPERNEO_PORT=9400 2>&1)
echo "$SHOW"
check "env source named" "grep -qF 'server.port = 9400  (env HYPERNEO_PORT)' <<<\"\$SHOW\""
check "flag source named" "grep -qF 'server.host = \"0.0.0.0\"  (flag)' <<<\"\$SHOW\""
check "file source named" "grep -qF 'server.maxSessions = 4  (file)' <<<\"\$SHOW\""
CMD=(migrate); cli HYPERNEO_PORT=9400 MAX_TOKENS=999
cat "$DIR/config.json"
check "migrate wrote env values and kept other content" \
  "[ \"\$(jq -c . '$DIR/config.json')\" = '{\"server\":{\"maxSessions\":4,\"port\":9400},\"other\":true,\"models\":{\"maxTokens\":999}}' ]"
CMD=(show); SHOW=$(cli 2>&1)
check "migrated value now comes from the file" "grep -qF 'server.port = 9400  (file)' <<<\"\$SHOW\""
echo '{bad' > "$DIR/config.json"; CMD=(migrate)
check "broken file is refused" "! cli HYPERNEO_PORT=9400 2>/dev/null"
check "broken file left unchanged" "[ \"\$(cat '$DIR/config.json')\" = '{bad' ]"
exit $fail
