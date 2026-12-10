#!/bin/bash
set -euo pipefail
BINARY=${1:?usage: compiled-migration-582-584.sh <compiled-binary> <fresh-run-dir>}
RUN=${2:?usage: compiled-migration-582-584.sh <compiled-binary> <fresh-run-dir>}
HERE=$(cd "$(dirname "$0")" && pwd)
DB="$RUN/data/daemon.db"
mkdir -p "$RUN/home"
start() {
  env -i HOME="$RUN/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin" \
    NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" \
    bun "$HERE/compiled-worker-startup.ts" "$BINARY" "$RUN" "$@"
}
state() {
  sqlite3 "$DB" "SELECT
    (SELECT count(*) FROM migration_markers WHERE key = 'migration_582') || ' ' ||
    (SELECT count(*) FROM sqlite_master WHERE name = 'idx_neo_todo_sessions_worker') || ' ' ||
    (SELECT count(*) FROM migration_markers WHERE key = 'migration_584') || ' ' ||
    (SELECT count(*) FROM pragma_table_info('work_started_sessions') WHERE name = 'checkout')"
}
expect() {
  local found
  found=$(state)
  echo "$1: marker582 index582 marker584 checkout = $found"
  [ "$found" = "$2" ] || { echo "FAIL: expected $2"; exit 1; }
}
start
expect "fresh" "1 1 1 1"
sqlite3 "$DB" "ALTER TABLE work_started_sessions DROP COLUMN checkout;
  DELETE FROM migration_markers WHERE key = 'migration_584';"
expect "rewound to 582" "1 1 0 0"
start --existing
expect "upgraded" "1 1 1 1"
start --existing
expect "restarted" "1 1 1 1"
echo "PASS: the compiled daemon upgrades a database that already ran 582"
