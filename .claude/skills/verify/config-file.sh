#!/bin/bash
# config-file.sh — prove the daemon reads $HYPERNEO_DATA_DIR/config.json.
#
# Usage: with-run.sh .claude/skills/verify/config-file.sh <port>
# Writes a config.json into the fresh run, launches the isolated daemon and
# checks: file values apply (logging.logFile creates the structured log and
# logging.logLevel makes the test-mode daemon print its warnings),
# a CLI flag beats the file (server.port), Space activates from the file,
# and an unknown section warns without stopping startup.
set -euo pipefail
PORT=${1:?usage: config-file.sh <port>}
HERE=$(cd "$(dirname "$0")" && pwd)
: "${RUN:?run inside with-run.sh}"
mkdir -p "$RUN/data" "$RUN/evidence"
LOG="$RUN/evidence/from-config-file.jsonl"
cat > "$RUN/data/config.json" <<JSON
{ "server": { "port": 1 }, "logging": { "logFile": "$LOG", "logLevel": "info" }, "flags": { "space": true }, "spaceEvents": { "externalEventDigestCountCap": 2 }, "server2": {} }
JSON
space_override=${2:-1}
VERIFY_SPACE_FROM_CONFIG="$space_override" "$HERE/launch.sh" "$PORT" "$RUN"
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
check "flag beats file: daemon answers on $PORT" "curl -fs -o /dev/null http://127.0.0.1:$PORT/"
check "file value applies: structured log exists" "[ -s '$LOG' ]"
if [ "$space_override" = empty ]; then
  check "empty override disables Space" "sqlite3 -readonly '$RUN/data/daemon.db' \"SELECT count(*) FROM sqlite_schema WHERE name='space_goals'\" | grep -qx 0"
else
  check "file enables Space" "sqlite3 -readonly '$RUN/data/daemon.db' 'SELECT count(*) FROM space_goals' | grep -qx 0"
fi
check "flags and event settings accepted" "! grep -E '(unsupported|invalid).* (flags|spaceEvents)' '$RUN/daemon.log'"
check "unknown section warns once" "[ \$(grep -c 'unsupported section server2' '$RUN/daemon.log' || true) = 1 ]"
exit $fail
