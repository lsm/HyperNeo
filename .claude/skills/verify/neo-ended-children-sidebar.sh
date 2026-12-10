#!/bin/bash
# usage: neo-ended-children-sidebar.sh <evidence-dir>. Owns its daemon, browser and cleanup.
set -euo pipefail
OUT=${1:?evidence dir}
cd "$(dirname "$0")/../../.."
export TMPDIR=${TMPDIR:-/tmp}
RUN=$(mktemp -d "$TMPDIR/hyperneo-verify.XXXXXX")
RUN=$(cd "$RUN" && pwd -P)
PORT=$((20000 + RANDOM % 20000)); export VERIFY_MOCK_PORT=$((40000 + RANDOM % 10000))
trap '.claude/skills/verify/stop.sh "$RUN" > /dev/null; rm -rf "$RUN"' EXIT
export VERIFY_NORMAL_PRIORITY=1 VERIFY_LOG_LEVEL=error HYPERNEO_DATA_DIR="$RUN/data"
mkdir -p "$OUT" "$RUN/neo"
.claude/skills/verify/launch.sh "$PORT" "$RUN" | tail -1
python3 -I - "$RUN/data/daemon.db" "$RUN/neo" <<'SEED'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1], timeout=20)
root = 'neo:00000000-0000-4000-8000-000000000001'
rows = [(root, 'Neo', 'active', None),
        ('neo:clone:one', 'Neo · 分身', 'ended', root),
        ('neo:clone:two', 'Neo · 分身', 'ended', root),
        ('neo:nightly:one', 'Neo nightly review', 'ended', root),
        ('synthetic-goal', 'Goal: synthetic', 'ended', None)]
for id, title, status, parent in rows:
    c.execute("INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,config,metadata,type,parent_id) VALUES (?,?,?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',?,'{\"provider\":\"anthropic\",\"model\":\"sonnet\"}','{}','worker',?)", (id, title, sys.argv[2], status, parent))
c.execute("INSERT INTO neo_session_bindings(session_id,kind) VALUES (?,'neo')", (root,))
c.commit()
SEED
CODE=$(env -i HOME="$RUN/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin" TMPDIR="$TMPDIR" \
  NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" HYPERNEO_SESSION_DOOR="$RUN/data/session-door.sock" \
  bun run packages/cli/main.ts pair --kind human |
  python3 -I -c "import json,sys;print(json.load(sys.stdin)['code'])")
look() {
  PAIR_CODE="$CODE" NODE_PATH="${PLAYWRIGHT_NODE_PATH:-/opt/homebrew/lib/node_modules/@playwright/cli/node_modules}" \
    "${VERIFY_NODE:-node}" .claude/skills/verify/neo-ended-children-sidebar.mjs "$PORT" "$RUN/browser.json" "$OUT" "$1"
}
look ended
.claude/skills/verify/stop.sh "$RUN" > /dev/null
.claude/skills/verify/launch.sh "$PORT" "$RUN" | tail -1
look archived
python3 -I -c "
import sqlite3, sys
for row in sqlite3.connect(sys.argv[1]).execute('SELECT id, status FROM sessions ORDER BY id'): print(*row)" \
  "$RUN/data/daemon.db" | tee "$OUT/statuses.txt"
