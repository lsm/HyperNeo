#!/bin/bash
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
EVIDENCE=$(mktemp -d "${TMPDIR:-/tmp}/verify-cleanup-check.XXXXXX")
runner=""
set -m
cleanup() {
  if [ -n "$runner" ]; then
    kill -TERM "$runner" 2>/dev/null || true
    wait "$runner" 2>/dev/null || true
  fi
  if [ -f "$EVIDENCE/ready" ]; then
    read -r daemon mock < "$EVIDENCE/ready"
    # Clean up the baseline leak too. These PIDs came from this fresh run.
    kill -TERM "$daemon" "$mock" 2>/dev/null || true
  elif [ -f "$EVIDENCE/run" ]; then
    "$HERE/stop.sh" "$(cat "$EVIDENCE/run")"
  fi
  echo "proof output: $EVIDENCE"
}
trap cleanup EXIT

result=0
for mode in success failure term int; do
  rm -f "$EVIDENCE/ready" "$EVIDENCE/run"
  read -r daemon_port mock_port <<< "$(bun -e '
    const servers = [1, 2].map(() => Bun.serve({hostname: "127.0.0.1", port: 0, fetch: () => new Response()}));
    console.log(servers.map(server => server.port).join(" "));
    for (const server of servers) server.stop(true);
  ')"
  env -i PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test VERIFY_MOCK_PORT="$mock_port" \
    VERIFY_NORMAL_PRIORITY=1 "$HERE/with-run.sh" bash -ec '
      printf "%s\n" "$RUN" > "$2/run"
      "$1/launch.sh" "$3" "$RUN"
      HYPERNEO_DATA_DIR="$RUN/data" "$1/doctor.sh" "$3" "$RUN"
      kill -0 "$(cat "$RUN/daemon.pid")" "$(cat "$RUN/mock-api.pid")"
      printf "%s %s\n" "$(cat "$RUN/daemon.pid")" "$(cat "$RUN/mock-api.pid")" > "$2/ready"
      case "$4" in
        failure) exit 42 ;;
        term|int) exec sleep 300 ;;
      esac
    ' bash "$HERE" "$EVIDENCE" "$daemon_port" "$mode" > "$EVIDENCE/$mode.log" 2>&1 &
  runner=$!
  if [ "$mode" = term ] || [ "$mode" = int ]; then
    for _ in $(seq 1 600); do
      [ ! -s "$EVIDENCE/ready" ] && kill -0 "$runner" 2>/dev/null || break
      sleep 0.25
    done
    if [ "$mode" = term ]; then signal=TERM; else signal=INT; fi
    kill "-$signal" "$runner" 2>/dev/null || true
  fi
  status=0
  wait "$runner" || status=$?
  runner=""
  if [ ! -s "$EVIDENCE/ready" ]; then
    cat "$EVIDENCE/$mode.log" >&2
    echo "$mode: launch did not reach ready (exit=$status)" >&2
    exit 2
  fi
  read -r daemon mock < "$EVIDENCE/ready"
  run=$(cat "$EVIDENCE/run")
  survivors=0
  for pid in "$daemon" "$mock"; do
    if ps -p "$pid" -o stat= | awk '$1 !~ /^Z/ {live=1} END {exit !live}'; then
      survivors=$((survivors + 1))
    fi
  done
  run_dirs=0
  if [ -d "$run" ]; then run_dirs=1; fi
  printf '%s: exit=%s survivors=%s run_dirs=%s\n' "$mode" "$status" "$survivors" "$run_dirs"
  case "$mode" in
    success) expected=0 ;;
    failure) expected=42 ;;
    term) expected=143 ;;
    int) expected=130 ;;
  esac
  if [ "$status" != "$expected" ] || [ "$survivors" != 0 ] || [ "$run_dirs" != 0 ]; then
    result=1
  fi
  if [ "$survivors" != 0 ]; then
    kill -TERM "$daemon" "$mock" 2>/dev/null || true
  fi
  rm -f "$EVIDENCE/ready" "$EVIDENCE/run"
done
exit "$result"
