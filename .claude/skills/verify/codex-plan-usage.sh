#!/bin/bash
# Codex plan usage on work.adapters and neo.model.rank, read here and from an attached daemon.
# Usage: codex-plan-usage.sh <portA> <portB> [live] (never 8399)
# The Codex app server is a fixture. With live it passes only the rate-limit read on to the
# signed-in Codex app, and the script prints percentages only.
set -euo pipefail
PA=${1:?usage: codex-plan-usage.sh <portA> <portB> [live]}
PB=${2:?usage: codex-plan-usage.sh <portA> <portB> [live]}
REAL=
[ "${3:-}" = live ] && REAL="$HOME/.codex/app-server-control/app-server-control.sock"
for P in "$PA" "$PB"; do
  [ "$P" = 8399 ] && { echo "refusing 8399"; exit 1; }
  lsof -nP -iTCP:"$P" -sTCP:LISTEN >/dev/null 2>&1 && { echo "port $P is busy"; exit 1; }
done
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
RUN=$(mktemp -d /tmp/codex-plan.XXXXXX)
cd "$ROOT"
PIDS=()
cleanup() {
  kill "${PIDS[@]}" 2>/dev/null || true
  wait "${PIDS[@]}" 2>/dev/null || true
  rm -rf "$RUN"
}
trap cleanup EXIT
mkdir "$RUN/bin"
printf '#!/bin/sh\nexit 1\n' | tee "$RUN/bin/gh" > "$RUN/bin/claude"
chmod +x "$RUN/bin/gh" "$RUN/bin/claude"
RUN_PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
isolated() {
  local dir="$RUN/$1"
  shift
  exec env -i HOME="$dir/home" PATH="$RUN_PATH" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test \
    HYPERNEO_DATA_DIR="$dir/data" "$@"
}
window() {
  echo "{\"usedPercent\":$1,\"windowDurationMins\":$2,\"resetsAt\":$(($(date +%s) + 9000))}"
}
plan() {
  mkdir -p "$RUN/$1/home" "$RUN/$1/data"
  echo "{\"accountId\":\"account-$1\",\"rateLimits\":{\"limitId\":\"codex\",\"primary\":$2,\"secondary\":$3}}" \
    > "$RUN/$1/home/codex-plan.json"
}
codex() {
  (isolated "$1" bun .claude/skills/verify/codex-plan-usage-server.ts "$RUN/$1/home" $REAL) \
    > "$RUN/$1/codex.log" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 1 50); do
    [ -S "$RUN/$1/home/.codex/app-server-control/app-server-control.sock" ] && return
    sleep 0.1
  done
  echo "FAIL: no Codex fixture"; cat "$RUN/$1/codex.log"; exit 1
}
daemon() {
  (isolated "$1" bun run packages/cli/main.ts --port "$2" --host 127.0.0.1 \
    --db-path "$RUN/$1/data/daemon.db") < /dev/null >> "$RUN/$1/daemon.log" 2>&1 &
  PIDS+=($!)
}
ready() {
  for _ in $(seq 1 120); do curl -fs -o /dev/null "http://127.0.0.1:$2/" && break; sleep 1; done
  for _ in $(seq 1 30); do [ -S "$RUN/$1/data/session-door.sock" ] && break; sleep 1; done
}
on_a() { HYPERNEO_DATA_DIR="$RUN/a/data" VERIFY_PORT="$PA" bun .claude/skills/verify/rpc.ts "$@"; }
usage() {
  on_a work.adapters "$1" | tee -a "$RUN/replies.json" | python3 -c '
import json,sys
shown = lambda w: w if isinstance(w, str) else str(w["usedPercent"]) + "%"
usage = next(a for a in json.load(sys.stdin)["reply"]["value"] if a["id"] == "codex-desktop").get("usage")
print("absent" if not usage else "5 hours " + shown(usage["fiveHour"]) + ", 7 days " + shown(usage["weekly"])
  + ("; " + usage["reason"] if "reason" in usage else ""))'
}
LINE='"harness":"codex-desktop","provider":"anthropic-codex","model":"gpt-6.1-sol"'
rank() {
  on_a neo.model.rank "{\"kind\":\"general\",\"lines\":[{$LINE},{$LINE,\"daemon\":\"b\"}]}" \
    | tee -a "$RUN/replies.json" | python3 -c '
import json,sys
reply = json.load(sys.stdin)["reply"]
for place in reply["ranked"] + reply["skipped"]:
    print(place["line"].get("daemon", "here") + ": " + place["reason"])'
}
calls() { grep -c "$2" "$RUN/$1/home/codex-calls.log" || true; }
matching() { echo "$1" | grep -cE "$2" || true; }
expect() {
  if [ "$2" = "$3" ]; then echo "ok: $1: $2"; else echo "FAIL: $1: got '$2', wanted '$3'"; exit 1; fi
}

plan a "$(window 73 10080)" null
plan b "$(window 17 10080)" "$(window 42 300)"
codex a
codex b
daemon a "$PA"
A_PID=$!
daemon b "$PB"
ready a "$PA"
ready b "$PB"
CODE=$(isolated b HYPERNEO_SESSION_DOOR="$RUN/b/data/session-door.sock" \
  bun run packages/cli/main.ts pair --kind daemon | python3 -c "import json,sys;print(json.load(sys.stdin)['code'])")
on_a daemon.attach "{\"daemonId\":\"b\",\"url\":\"ws://127.0.0.1:$PB/ws\",\"code\":\"$CODE\"}" > /dev/null

expect "not asked for" "$(usage '{}')" "absent"
HERE=$(usage '{"usage":true}')
THERE=$(usage '{"daemon":"b","usage":true}')
RANKED=$(rank)
echo "ranking:
$RANKED"
if [ -n "$REAL" ]; then
  echo "signed-in Codex, this daemon: $HERE"
  echo "signed-in Codex, attached daemon: $THERE"
  expect "both daemons give a weekly figure" "$(matching "$HERE
$THERE" '7 days [0-9.]+%')" 2
  expect "ranking lines with a weekly figure" "$(matching "$RANKED" '7 days [0-9.]+% used')" 2
else
  expect "this daemon, only a 7-day window" "$HERE" \
    "5 hours unknown, 7 days 73%; Codex reports no 5-hour window for this plan."
  expect "attached daemon, 7-day window listed first" "$THERE" "5 hours 42%, 7 days 17%"
  expect "figures in the ranking" \
    "$(matching "$RANKED" 'here: .*7 days 73% used|b: .*5 hours 42% used, 7 days 17% used')" 2
fi
expect "rate-limit reads on each Codex" "$(calls a rateLimits) $(calls b rateLimits)" "1 1"
expect "threads or turns started" "$(calls a '/start')$(calls b '/start')" "00"
if [ -z "$REAL" ]; then
  kill "$A_PID"
  wait "$A_PID" 2>/dev/null || true
  touch "$RUN/a/home/signed-out"
  daemon a "$PA"
  ready a "$PA"
  expect "signed-out Codex" "$(usage '{"usage":true}')" \
    "5 hours unknown, 7 days unknown; Codex did not answer. Check that the Codex app is open and signed in."
fi
expect "account or email in replies or logs" \
  "$(matching "$(cat "$RUN/replies.json" "$RUN"/?/daemon.log)" 'example\.test|account-[ab]|accountId')" 0
echo "PASS"
