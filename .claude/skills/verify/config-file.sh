#!/bin/bash
# config-file.sh — prove the daemon reads $HYPERNEO_DATA_DIR/config.json.
#
# Usage: with-run.sh .claude/skills/verify/config-file.sh <port>
# Writes a config.json into the fresh run, launches the isolated daemon and
# checks: file values apply (logging.logFile creates the structured log and
# logging.logLevel makes the test-mode daemon print its warnings),
# a CLI flag beats the file (server.port), and a key getConfig does not read yet
# (flags) or an unknown section warns without stopping startup.
set -euo pipefail
PORT=${1:?usage: config-file.sh <port>}
HERE=$(cd "$(dirname "$0")" && pwd)
: "${RUN:?run inside with-run.sh}"
mkdir -p "$RUN/data" "$RUN/evidence"
LOG="$RUN/evidence/from-config-file.jsonl"
cat > "$RUN/data/config.json" <<JSON
{ "server": { "port": 1 }, "logging": { "logFile": "$LOG", "logLevel": "info" }, "flags": { "space": true }, "server2": {} }
JSON
"$HERE/launch.sh" "$PORT" "$RUN"
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
check "flag beats file: daemon answers on $PORT" "curl -fs -o /dev/null http://127.0.0.1:$PORT/"
check "file value applies: structured log exists" "[ -s '$LOG' ]"
check "unread key warns" "grep -q 'unsupported section flags' '$RUN/daemon.log'"
check "unknown section warns once" "[ \$(grep -c 'unsupported section server2' '$RUN/daemon.log' || true) = 1 ]"
exit $fail
