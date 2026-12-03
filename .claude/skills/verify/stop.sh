#!/bin/bash
set -uo pipefail

alive() {
  local processes
  kill -0 -- "$1" 2>/dev/null || return 1
  processes=$(ps -axo pid=,pgid=,stat=) || return 0
  awk -v target="$1" '
    $3 !~ /^Z/ && (target < 0 ? $2 == -target : $1 == target) { live=1 }
    END { exit !live }
  ' <<< "$processes"
}

stop_process() {
  local target=$1
  kill -TERM -- "$target" 2>/dev/null || true
  for _ in $(seq 1 150); do
    alive "$target" || return 0
    sleep 0.1
  done
  kill -KILL -- "$target" 2>/dev/null || true
  for _ in $(seq 1 10); do
    alive "$target" || return 0
    sleep 0.1
  done
  return 1
}

sweep() {
  local targets target
  # Use the process table only. An orphan may have its files on an unavailable volume.
  targets=$(ps -wwaxo uid=,pid=,ppid=,pgid=,etime=,stat=,command= | awk -v uid="$UID" '
    function age(value, parts, days, count, seconds, i) {
      days=0
      if (split(value, parts, "-") == 2) { days=parts[1]; value=parts[2] }
      count=split(value, parts, ":")
      seconds=0
      for (i=1; i<=count; i++) seconds=60*seconds + parts[i]
      return 86400*days + seconds
    }
    function is_daemon() {
      return $8 == "run" && $9 == "packages/cli/main.ts" &&
        $0 ~ / --host 127[.]0[.]0[.]1 --db-path .*\/hyperneo-verify[.][^\/]+\/data\/daemon[.]db$/
    }
    $6 !~ /^Z/ { live[$2]=1 }
    $1 == uid && $3 == 1 && $6 !~ /^Z/ && age($5) >= 10800 {
      if ($2 == $4 &&
          (($7 ~ /^hyperneo-verify:[0-9]+:daemon$/ && is_daemon()) ||
           ($7 ~ /^hyperneo-verify:[0-9]+:mock-api$/ && $8 ~ /^[.]claude\/skills\/verify\/[^\/]+[.]ts$/))) {
        split($7, tag, ":")
        groups[$2]=tag[2]
      } else if ($7 ~ /(^|\/)bun$/ &&
          (is_daemon() || ($8 == ".claude/skills/verify/mock-api.ts" && NF == 8))) {
        print $2
      }
    }
    END { for (pid in groups) if (!(groups[pid] in live)) print -pid }
  ') || return 1
  for target in $targets; do
    if stop_process "$target"; then
      echo "stopped orphaned verify service ($target)" >&2
    else
      echo "orphaned verify service ($target) is still running" >&2
    fi
  done
}

valid_pid() {
  [[ "$1" =~ ^([2-9]|[1-9][0-9]+)$ ]]
}

case "${1:-}" in
  --sweep)
    sweep
    exit $?
    ;;
  --group)
    valid_pid "${2:-}" || exit 64
    stop_process "-$2"
    exit $?
    ;;
esac

RUN=${1:?usage: stop.sh <run-dir> | --sweep}
status=0
for name in daemon mock-api; do
  pid=$(cat "$RUN/$name.pid" 2>/dev/null) || continue
  if ! valid_pid "$pid"; then
    echo "invalid PID for $name" >&2
    status=1
    continue
  fi
  # Legacy launches shared the caller's process group.
  target="-$pid"
  if ! alive "$target" && alive "$pid"; then
    pkill -TERM -P "$pid" 2>/dev/null || true
    target=$pid
  fi
  if stop_process "$target"; then
    rm -f "$RUN/$name.pid" || status=1
    echo "stopped $name ($pid)"
  else
    echo "$name ($pid) is still shutting down; do not reuse its run dir yet" >&2
    status=1
  fi
done
exit "$status"
