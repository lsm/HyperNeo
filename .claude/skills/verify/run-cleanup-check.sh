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
    read -r daemon mock watch < "$EVIDENCE/ready"
    "$HERE/stop.sh" --group "$daemon" "$mock" "$watch"
  fi
  if [ -f "$EVIDENCE/run" ]; then
    run=$(cat "$EVIDENCE/run")
    "$HERE/stop.sh" "$run"
    rm -rf "$run"
  fi
  echo "proof output: $EVIDENCE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cat > "$EVIDENCE/ps" <<'PS'
#!/bin/bash
export TZ=${TZ:-$(cat "$VERIFY_TEST_TIMEZONE")}
exec /bin/ps "$@"
PS
chmod +x "$EVIDENCE/ps"

result=0
for mode in success failure term int kill age; do
  rm -f "$EVIDENCE/ready" "$EVIDENCE/run"
  read -r daemon_port mock_port <<< "$(bun -e '
    const servers = [1, 2].map(() => Bun.serve({hostname: "127.0.0.1", port: 0, fetch: () => new Response()}));
    console.log(servers.map(server => server.port).join(" "));
    for (const server of servers) server.stop(true);
  ')"
  env -i PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test VERIFY_MOCK_PORT="$mock_port" \
    VERIFY_NORMAL_PRIORITY=1 "$HERE/with-run.sh" bash -ec '
      printf "%s\n" "$RUN" > "$2/run"
      if [ "$4" = age ]; then export VERIFY_RUN_MAX_SECONDS=20; fi
      if [ "$4" = kill ]; then
        export PATH="$2:$PATH" VERIFY_TEST_TIMEZONE="$2/timezone"
        echo UTC0 > "$VERIFY_TEST_TIMEZONE"
      fi
      "$1/launch.sh" "$3" "$RUN"
      HYPERNEO_DATA_DIR="$RUN/data" "$1/doctor.sh" "$3" "$RUN"
      daemon=$(cat "$RUN/daemon.pid")
      mock=$(cat "$RUN/mock-api.pid")
      watch=$(cat "$RUN/watch.pid")
      kill -0 "$daemon" "$mock" "$watch"
      printf "%s %s %s\n" "$daemon" "$mock" "$watch" > "$2/ready"
      case "$4" in
        failure) exit 42 ;;
        term|int) exec sleep 300 ;;
        kill)
          echo UTC+11 > "$VERIFY_TEST_TIMEZONE"
          sleep 6
          HYPERNEO_DATA_DIR="$RUN/data" "$1/doctor.sh" "$3" "$RUN"
          echo "services survived the timezone change"
          kill -KILL "$VERIFY_RUN_OWNER"
          ;;
        age)
          for _ in $(seq 1 160); do
            if ! ps -axo pgid=,stat= | awk -v daemon="$daemon" -v mock="$mock" '\''
              ($1 == daemon || $1 == mock) && $2 !~ /^Z/ {live=1}
              END {exit !live}
            '\''; then
              kill -0 "$VERIFY_RUN_OWNER"
              echo "age limit stopped both services while the owner was alive"
              exit 0
            fi
            sleep 0.25
          done
          echo "services survived the age limit" >&2
          exit 1
          ;;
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
  read -r daemon mock watch < "$EVIDENCE/ready"
  run=$(cat "$EVIDENCE/run")
  for _ in $(seq 1 40); do
    survivors=$(ps -axo pgid=,stat= | awk -v daemon="$daemon" -v mock="$mock" -v watch="$watch" '
      ($1 == daemon || $1 == mock || $1 == watch) && $2 !~ /^Z/ {live++}
      END {print live+0}
    ')
    if [ "$survivors" = 0 ] || [ "$mode" != kill ]; then break; fi
    sleep 0.25
  done
  run_dirs=0
  if [ -d "$run" ]; then run_dirs=1; fi
  printf '%s: exit=%s survivors=%s run_dirs=%s\n' "$mode" "$status" "$survivors" "$run_dirs"
  case "$mode" in
    success|age) expected=0 ;;
    failure) expected=42 ;;
    term) expected=143 ;;
    int) expected=130 ;;
    kill) expected=137 ;;
  esac
  expected_dirs=0
  if [ "$mode" = kill ]; then expected_dirs=1; fi
  if [ "$status" != "$expected" ] || [ "$survivors" != 0 ] || [ "$run_dirs" != "$expected_dirs" ]; then
    result=1
  fi
  if [ "$mode" = kill ] && { [ -e "$run/daemon.pid" ] || [ -e "$run/mock-api.pid" ] || [ -e "$run/watch.pid" ]; }; then
    echo "kill: stale PID files remain" >&2
    result=1
  fi
  if [ "$run_dirs" != 0 ]; then
    "$HERE/stop.sh" "$run"
    rm -rf "$run"
  elif [ "$survivors" != 0 ]; then
    "$HERE/stop.sh" --group "$daemon" "$mock" "$watch"
  fi
  rm -f "$EVIDENCE/ready" "$EVIDENCE/run"
done
exit "$result"
