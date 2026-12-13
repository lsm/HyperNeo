#!/bin/bash
# config-file.sh — prove the daemon reads $HYPERNEO_DATA_DIR/config.json.
#
# Usage: with-run.sh .claude/skills/verify/config-file.sh <port>
# Writes a config.json into the fresh run, launches the isolated daemon and
# checks: a file value applies (logging.logFile creates the structured log),
# a CLI flag beats the file (server.port), an env var beats the file and logs
# one override line (LOG_LEVEL), and an unknown key warns without stopping startup.
set -euo pipefail
PORT=${1:?usage: config-file.sh <port>}
HERE=$(cd "$(dirname "$0")" && pwd)
: "${RUN:?run inside with-run.sh}"
mkdir -p "$RUN/data" "$RUN/evidence"
LOG="$RUN/evidence/from-config-file.jsonl"
cat > "$RUN/data/config.json" <<JSON
{ "server": { "port": 1 }, "logging": { "logFile": "$LOG", "logLevel": "error" }, "server2": {} }
JSON
VERIFY_LOG_LEVEL=info "$HERE/launch.sh" "$PORT" "$RUN"
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
check "flag beats file: daemon answers on $PORT" "curl -fs -o /dev/null http://127.0.0.1:$PORT/"
check "file value applies: structured log exists" "[ -s '$LOG' ]"
check "env beats file: one override line" "[ \$(grep -c 'LOG_LEVEL overrides config logging.logLevel' '$RUN/daemon.log' || true) = 1 ]"
check "unknown key warns" "grep -q 'unknown section server2' '$RUN/daemon.log'"
exit $fail
