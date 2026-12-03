#!/bin/bash
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PORT=${1:?usage: launch.sh <port> [run-dir]}
if [ -z "${VERIFY_RUN_OWNER:-}" ]; then "$HERE/stop.sh" --sweep; fi
owner=${VERIFY_RUN_OWNER:-$PPID}
RUN=${2:-$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX")}
REPO=${VERIFY_REPO:-$(cd "$(dirname "$0")/../../.." && pwd)}
[ "$PORT" = 8399 ] && { echo "refusing 8399: that is the real daemon's port"; exit 1; }
MOCK_PORT=${VERIFY_MOCK_PORT:-8000}
if ! [[ "$MOCK_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$MOCK_PORT" -gt 65535 ] ||
  [ "$MOCK_PORT" = 8399 ] || [ "$MOCK_PORT" = "$PORT" ]; then
  echo "invalid mock port: choose 1-65535, excluding 8399 and the daemon port"
  exit 1
fi
for p in "$PORT" "$MOCK_PORT"; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $p is busy"; exit 1; fi
done
mkdir -p "$RUN/home" "$RUN/data" "$RUN/bin" "$RUN/evidence"
cp "$REPO/.claude/skills/verify/${VERIFY_GH_STUB:-gh-stub.sh}" "$RUN/bin/gh"
clean_env=(env -i HOME="$RUN/home" PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
  TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test HYPERNEO_USE_DEV_PROXY=1 HYPERNEO_SPACE="${HYPERNEO_SPACE:-on}"
  ${VERIFY_LOG_LEVEL:+LOG_LEVEL=$VERIFY_LOG_LEVEL}
  ${VERIFY_MOCK_PORT:+VERIFY_MOCK_PORT=$VERIFY_MOCK_PORT}
  ${VERIFY_COPILOT_CLI_PATH:+COPILOT_CLI_PATH=$VERIFY_COPILOT_CLI_PATH})
cd "$REPO"
# Monitor mode gives each background service its own process group.
set -m
trap 'if [ "$?" != 0 ]; then "$HERE/stop.sh" "$RUN"; fi' EXIT
interrupted=0
trap 'interrupted=130' INT
trap 'interrupted=143' TERM
tagged=(/bin/bash -c 'name=$1; shift; exec -a "$name" "$@"' verify-service)
"${clean_env[@]}" "${tagged[@]}" "hyperneo-verify:$owner:mock-api" bun ".claude/skills/verify/${VERIFY_MOCK:-mock-api.ts}" < /dev/null > "$RUN/mock-api.log" 2>&1 &
echo $! > "$RUN/mock-api.pid"
low=(nice -n 19)
[ -x /usr/sbin/taskpolicy ] && low=(/usr/sbin/taskpolicy -b nice -n 19)
[ "${VERIFY_NORMAL_PRIORITY:-0}" = 1 ] && low=(env)
"${clean_env[@]}" HYPERNEO_DATA_DIR="$RUN/data" "${low[@]}" \
  "${tagged[@]}" "hyperneo-verify:$owner:daemon" bun run packages/cli/main.ts --port "$PORT" --host 127.0.0.1 --db-path "$RUN/data/daemon.db" \
  < /dev/null > "$RUN/daemon.log" 2>&1 &
echo $! > "$RUN/daemon.pid"
trap 'exit 130' INT
trap 'exit 143' TERM
if [ "$interrupted" != 0 ]; then exit "$interrupted"; fi
for _ in $(seq 1 120); do
  kill -0 "$(cat "$RUN/daemon.pid")" 2>/dev/null || { echo "daemon exited; see $RUN/daemon.log"; exit 1; }
  if curl -fs -o /dev/null "http://127.0.0.1:$PORT/"; then
    echo "ready: http://127.0.0.1:$PORT  run dir: $RUN"
    exit 0
  fi
  sleep 1
done
echo "daemon did not become ready; see $RUN/daemon.log"
exit 1
