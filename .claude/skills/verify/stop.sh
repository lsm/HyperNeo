#!/bin/bash
set -uo pipefail

alive() {
  local processes
  if [ "$#" = 1 ]; then kill -0 -- "$1" 2>/dev/null || return 1; fi
  processes=$(ps -axo pid=,pgid=,stat=) || return 0
  awk -v targets="$*" '
    BEGIN { count=split(targets, ids); for (i=1; i<=count; i++) wanted[ids[i]]=1 }
    $3 !~ /^Z/ && (($1 in wanted) || (-$2 in wanted)) { live=1 }
    END { exit !live }
  ' <<< "$processes"
}

legacy_tree() {
  ps -axo uid=,pid=,ppid= | awk -v uid="$UID" -v roots="$*" '
    BEGIN { count=split(roots, ids); for (i=1; i<=count; i++) root[ids[i]]=1 }
    $1 == uid { parent[$2]=$3 }
    END {
      for (pid in parent)
        for (ancestor=pid; ancestor>1; ancestor=parent[ancestor])
          if (ancestor in root) { printf "%s ", pid; break }
    }
  '
}

stop_process() {
  local target=$1 signal tree attempts=150
  local targets=("$@")
  for signal in TERM KILL; do
    if (( target > 0 )); then
      # Follow descendants before their leaders can exit and leave them behind.
      tree=$(legacy_tree "${targets[@]}") || return 1
      [ -n "$tree" ] || return 0
      read -r -a targets <<< "$tree"
    fi
    kill "-$signal" -- "${targets[@]}" 2>/dev/null || true
    for _ in $(seq 1 "$attempts"); do
      alive "${targets[@]}" || return 0
      sleep 0.1
    done
    attempts=10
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
           ($7 ~ /^hyperneo-verify:[0-9]+:mock-api$/ && $8 ~ /^[.]claude\/skills\/verify\/[^\/]+[.]ts$/) ||
           ($7 ~ /^hyperneo-verify:[0-9]+:watch$/ && $8 ~ /\/launch[.]sh$/ && $9 == "--watch-owner"))) {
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
    shift
    [ "$#" -gt 0 ] || exit 64
    groups=()
    for pid; do
      valid_pid "$pid" || exit 64
      groups+=("-$pid")
    done
    stop_process "${groups[@]}"
    exit $?
    ;;
esac

RUN=${1:?usage: stop.sh <run-dir> | --sweep}
status=0
for name in daemon mock-api watch; do
  pid=$(cat "$RUN/$name.pid" 2>/dev/null) || continue
  if ! valid_pid "$pid"; then
    echo "invalid PID for $name" >&2
    status=1
    continue
  fi
  # Legacy launches shared the caller's process group.
  target="-$pid"
  if ! alive "$target" && alive "$pid"; then target=$pid; fi
  if stop_process "$target"; then
    rm -f "$RUN/$name.pid" || status=1
    echo "stopped $name ($pid)"
  else
    echo "$name ($pid) is still shutting down; do not reuse its run dir yet" >&2
    status=1
  fi
done
exit "$status"
