#!/bin/bash
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)

owner_identity() {
  if [[ "$OSTYPE" == linux* ]]; then
    local stat fields
    { stat=$(<"/proc/$1/stat"); } 2>/dev/null || return 1
    # Skip the parenthesized command name. Field 22 is the start tick since boot.
    read -r -a fields <<< "${stat##*) }"
    [[ "${fields[0]:-Z}" != Z && -n "${fields[19]:-}" ]] || return 1
    printf '%s\n' "${fields[19]}"
  else
    # macOS formats the stored kernel start time. Use a fixed timezone and locale.
    TZ=UTC0 LC_ALL=C ps -p "$1" -o stat= -o lstart= | awk '$1 !~ /^Z/ { $1=""; print }'
  fi
}

if [ "${1:-}" = --watch-owner ]; then
  owner=$2 identity=$3 max_age=$4 daemon_pid=$5 mock_pid=$6 RUN=$7
  cleanup() {
    trap '' INT TERM
    "$HERE/stop.sh" --group "$daemon_pid" "$mock_pid" || exit 1
    rm -f -- "$RUN/daemon.pid" "$RUN/mock-api.pid" "$RUN/watch.pid"
  }
  trap cleanup EXIT
  trap 'exit 0' INT TERM
  while (( SECONDS < max_age )) && [ "$(owner_identity "$owner")" = "$identity" ]; do
    sleep 5
  done
  exit 0
fi

PORT=${1:?usage: launch.sh <port> [run-dir]}
if [ -z "${VERIFY_RUN_OWNER:-}" ]; then "$HERE/stop.sh" --sweep; fi
owner=${VERIFY_RUN_OWNER:-$PPID}
if ! identity=$(owner_identity "$owner") || [ -z "$identity" ]; then
  echo "verify run owner has exited" >&2
  exit 1
fi
max_age=${VERIFY_RUN_MAX_SECONDS:-10800}
[[ "$max_age" =~ ^[1-9][0-9]{0,8}$ ]] || { echo "invalid verify run age limit" >&2; exit 1; }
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
  TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test HYPERNEO_USE_DEV_PROXY=1
  ${VERIFY_LOG_LEVEL:+LOG_LEVEL=$VERIFY_LOG_LEVEL}
  ${VERIFY_MOCK_PORT:+VERIFY_MOCK_PORT=$VERIFY_MOCK_PORT}
  ${VERIFY_COPILOT_CLI_PATH:+COPILOT_CLI_PATH=$VERIFY_COPILOT_CLI_PATH})
case "${VERIFY_SPACE_FROM_CONFIG:-0}" in
  1) ;;
  empty) clean_env+=(HYPERNEO_SPACE=) ;;
  *) clean_env+=(HYPERNEO_SPACE="${HYPERNEO_SPACE:-on}") ;;
esac
cd "$REPO"
# Monitor mode gives each background service its own process group.
set -m
trap 'if [ "$?" != 0 ]; then "$HERE/stop.sh" "$RUN"; fi' EXIT
interrupted=0
trap 'interrupted=130' INT
trap 'interrupted=143' TERM
trap 'interrupted=129' HUP
tagged=(/bin/bash -c 'name=$1; shift; exec -a "$name" "$@"' verify-service)
"${clean_env[@]}" "${tagged[@]}" "hyperneo-verify:$owner:mock-api" bun ".claude/skills/verify/${VERIFY_MOCK:-mock-api.ts}" < /dev/null > "$RUN/mock-api.log" 2>&1 &
mock_pid=$!
echo "$mock_pid" > "$RUN/mock-api.pid"
low=(nice -n 19)
[ -x /usr/sbin/taskpolicy ] && low=(/usr/sbin/taskpolicy -b nice -n 19)
[ "${VERIFY_NORMAL_PRIORITY:-0}" = 1 ] && low=(env)
"${clean_env[@]}" HYPERNEO_DATA_DIR="$RUN/data" ${VERIFY_WORKER_ROOT:+HYPERNEO_WORKER_ROOT="$VERIFY_WORKER_ROOT"} "${low[@]}" \
  "${tagged[@]}" "hyperneo-verify:$owner:daemon" bun run packages/cli/main.ts --port "$PORT" --host 127.0.0.1 --db-path "$RUN/data/daemon.db" \
  ${VERIFY_WORKSPACE:+--workspace "$VERIFY_WORKSPACE"} \
  < /dev/null > "$RUN/daemon.log" 2>&1 &
daemon_pid=$!
echo "$daemon_pid" > "$RUN/daemon.pid"
# This group must survive loss of the owner's shell or terminal.
nohup "${tagged[@]}" "hyperneo-verify:$owner:watch" /bin/bash "$HERE/launch.sh" \
  --watch-owner "$owner" "$identity" "$max_age" "$daemon_pid" "$mock_pid" "$RUN" \
  < /dev/null > "$RUN/watch.log" 2>&1 &
echo $! > "$RUN/watch.pid"
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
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
