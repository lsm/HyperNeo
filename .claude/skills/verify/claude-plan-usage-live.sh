#!/bin/bash
# Claude plan usage from this machine's signed-in claude CLI. Prints percentages only.
# Usage: claude-plan-usage-live.sh <port> (never 8399)
set -euo pipefail
PORT=${1:?usage: claude-plan-usage-live.sh <port>}
[ "$PORT" = 8399 ] && { echo "refusing 8399"; exit 1; }
lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && { echo "port $PORT is busy"; exit 1; }
CLAUDE=$(command -v claude) || { echo "claude is not installed"; exit 1; }
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
RUN=$(mktemp -d "${TMPDIR:-/tmp}/claude-plan-live.XXXXXX")
cd "$ROOT"
PID=
stop() {
  [ -z "$PID" ] && return
  kill "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
  PID=
}
trap 'stop; rm -rf "$RUN"' EXIT
mkdir "$RUN/bin"
printf '#!/bin/sh\nHOME=%q exec %q "$@"\n' "$HOME" "$CLAUDE" > "$RUN/bin/claude"
printf '#!/bin/sh\nexit 1\n' > "$RUN/bin/gh"
chmod +x "$RUN/bin/claude" "$RUN/bin/gh"
SESSIONS="Library/Application Support/Claude/claude-code-sessions"
usage() {
  local dir="$RUN/$1"
  mkdir -p "$dir/data" "$dir/home/.claude" "$dir/home/$(dirname "$SESSIONS")"
  ln -s "$HOME/$SESSIONS" "$dir/home/$SESSIONS"
  echo '{"claudeAiOauth":{"accessToken":"synthetic-stored-token"}}' > "$dir/home/.claude/.credentials.json"
  env -i HOME="$dir/home" USER="$USER" PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin" \
    TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test HYPERNEO_TEST_USE_HUMAN_LOGIN=1 HYPERNEO_DATA_DIR="$dir/data" \
    ${2:+"$2"} bun run packages/cli/main.ts --port "$PORT" --host 127.0.0.1 --db-path "$dir/data/daemon.db" \
    < /dev/null > "$dir/daemon.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 120); do curl -fs -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 1; done
  HYPERNEO_DATA_DIR="$dir/data" VERIFY_PORT="$PORT" bun .claude/skills/verify/rpc.ts work.adapters '{"usage":true}' > "$dir/reply.json"
  stop
  python3 - "$dir/reply.json" <<'PY' | tee "$dir/shown"
import json, sys
shown = lambda w: w if isinstance(w, str) else f'{w["usedPercent"]}%'
rows = {a["id"]: a.get("usage") for a in json.load(open(sys.argv[1]))["reply"]["value"]}
for driver in ["claude-code", "claude-desktop"]:
    print(f'{driver}: 5 hours {shown(rows[driver]["fiveHour"])}, 7 days {shown(rows[driver]["weekly"])}')
PY
}
echo "signed-in claude:"
usage signed-in
[ "$(grep -c '7 days [0-9.]*%' "$RUN/signed-in/shown")" = 2 ] || { echo "FAIL: a driver has no weekly figure"; exit 1; }
echo "daemon started with only a token:"
usage token-only CLAUDE_CODE_OAUTH_TOKEN=synthetic-given-token
[ "$(grep -c '5 hours unknown, 7 days unknown' "$RUN/token-only/shown")" = 2 ] || { echo "FAIL: a token-only login was not unknown"; exit 1; }
echo "PASS"
