#!/bin/bash
# Claude plan usage on work.adapters, read here and from an attached daemon.
# Usage: claude-plan-usage.sh <portA> <portB> (never 8399). The claude CLI is a fixture.
set -euo pipefail
PA=${1:?usage: claude-plan-usage.sh <portA> <portB>}
PB=${2:?usage: claude-plan-usage.sh <portA> <portB>}
for P in "$PA" "$PB"; do
  [ "$P" = 8399 ] && { echo "refusing 8399"; exit 1; }
  lsof -nP -iTCP:"$P" -sTCP:LISTEN >/dev/null 2>&1 && { echo "port $P is busy"; exit 1; }
done
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
RUN=$(mktemp -d "${TMPDIR:-/tmp}/claude-plan.XXXXXX")
cd "$ROOT"
PIDS=()
cleanup() {
  kill "${PIDS[@]}" 2>/dev/null || true
  wait "${PIDS[@]}" 2>/dev/null || true
  rm -rf "$RUN"
}
trap cleanup EXIT
mkdir "$RUN/bin"
printf '#!/bin/sh\nexec bun %s/.claude/skills/verify/claude-plan-usage-cli.ts "$@"\n' "$ROOT" > "$RUN/bin/claude"
printf '#!/bin/sh\nexit 1\n' > "$RUN/bin/gh"
chmod +x "$RUN/bin/claude" "$RUN/bin/gh"
RUN_PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
desktop_session() {
  local dir="$RUN/$1/home/Library/Application Support/Claude/claude-code-sessions/account/$2"
  mkdir -p "$dir"
  echo '{}' > "$dir/local_$(uuidgen).json"
}
prepare() {
  mkdir -p "$RUN/$1/home" "$RUN/$1/data"
  echo "{\"org\":\"org-$1\",\"rateLimits\":$2}" > "$RUN/$1/home/claude-plan.json"
  desktop_session "$1" "org-$1"
  mkdir "$RUN/$1/home/.claude"
  echo '{"claudeAiOauth":{"accessToken":"synthetic-stored-token"}}' > "$RUN/$1/home/.claude/.credentials.json"
}
in_days() { python3 -c 'import datetime as d,sys;print((d.datetime.now(d.timezone.utc)+d.timedelta(days=float(sys.argv[1]))).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$1"; }
week() { echo "\"seven_day\":{\"utilization\":$1,\"resets_at\":\"$(in_days "$2")\"}"; }
prepare a "{\"five_hour\":null,$(week 40 5.82)}"
prepare b "{\"five_hour\":{\"utilization\":72,\"resets_at\":\"$(in_days 0.1)\"},$(week 63 1.62)}"
start() {
  env -i HOME="$RUN/$1/home" PATH="$RUN_PATH" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test \
    HYPERNEO_TEST_USE_HUMAN_LOGIN=1 HYPERNEO_DATA_DIR="$RUN/$1/data" \
    bun run packages/cli/main.ts --port "$2" --host 127.0.0.1 --db-path "$RUN/$1/data/daemon.db" \
    < /dev/null > "$RUN/$1/daemon.log" 2>&1 &
  PIDS+=($!)
}
start a "$PA"
start b "$PB"
for P in "$PA" "$PB"; do for _ in $(seq 1 120); do curl -fs -o /dev/null "http://127.0.0.1:$P/" && break; sleep 1; done; done
for D in a b; do for _ in $(seq 1 30); do [ -S "$RUN/$D/data/session-door.sock" ] && break; sleep 1; done; done
CODE=$(env -i HOME="$RUN/b/home" PATH="$RUN_PATH" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/b/data" HYPERNEO_SESSION_DOOR="$RUN/b/data/session-door.sock" \
  bun run packages/cli/main.ts pair --kind daemon | python3 -c "import json,sys;print(json.load(sys.stdin)['code'])")
on_a() { HYPERNEO_DATA_DIR="$RUN/a/data" VERIFY_PORT="$PA" bun .claude/skills/verify/rpc.ts "$@"; }
on_a daemon.attach "{\"daemonId\":\"b\",\"url\":\"ws://127.0.0.1:$PB/ws\",\"code\":\"$CODE\"}" > /dev/null
calls() { grep -c "$2" "$RUN/$1/home/claude-calls.log" 2>/dev/null || true; }
expect() {
  if [ "$2" = "$3" ]; then echo "ok: $1: $2"; else echo "FAIL: $1: got '$2', wanted '$3'"; exit 1; fi
}
usage() {
  on_a work.adapters "$1" | tee -a "$RUN/replies.json" | python3 -c '
import json,sys
shown = lambda w: w if isinstance(w, str) else str(w["usedPercent"])
rows = {a["id"]: a.get("usage") for a in json.load(sys.stdin)["reply"]["value"]}
print(" ".join(f"{i}=" + (shown(rows[i]["fiveHour"]) + "/" + shown(rows[i]["weekly"]) if rows.get(i) else "absent") for i in ["claude-code", "claude-desktop"]))'
}
expect "not asked for" "$(usage '{}')" "claude-code=absent claude-desktop=absent"
expect "claude calls before asking" "$(calls a get_usage)$(calls b get_usage)" ""
expect "this daemon, no 5-hour window" "$(usage '{"usage":true}')" "claude-code=unknown/40 claude-desktop=unknown/40"
expect "attached daemon" "$(usage '{"daemon":"b","usage":true}')" "claude-code=72/63 claude-desktop=72/63"
LINE='"harness":"claude-code","provider":"anthropic","model":"claude-opus-5-5"'
rank() {
  on_a neo.model.rank "{\"kind\":\"general\",\"lines\":[{$LINE},{$LINE,\"daemon\":\"b\"}]}" | tee -a "$RUN/replies.json" | python3 -c '
import json,sys
for place in json.load(sys.stdin)["reply"]["ranked"]:
    print(place["line"].get("daemon", "here") + ": " + place["reason"])'
}
HERE="5 hours unknown, 7 days 40% used (10% a day for 5.8 days)"
THERE="5 hours 72% used, 7 days 63% used (23% a day for 1.6 days)"
expect "ranking, the plan about to reset with room left first" "$(rank)" "b: leads, most weekly room per day: $THERE
here: $HERE"
prefer() {
  on_a pack.preferences.set "{\"pack\":\"model-routing\",\"scope\":{\"kind\":\"global\",\"key\":\"\"},\"key\":\"$1\",\"value\":$2}" >> "$RUN/replies.json"
}
SAVED='"provider":"anthropic","model":"claude-opus-5-5"'
prefer routes "[{\"kind\":\"general\",\"lines\":[{$SAVED,\"daemon\":\"local\"}]}]"
expect "ranking, a route that prefers this machine" "$(rank)" "here: leads, first in the saved route: $HERE
b: $THERE"
prefer rules "[{\"line\":{$SAVED,\"daemon\":\"local\"},\"never\":{}}]"
expect "ranking, a rule that excludes this machine" "$(rank)" "b: $THERE"
sleep 1
desktop_session b org-other
expect "attached daemon, Desktop on another account" "$(usage '{"daemon":"b","usage":true}')" "claude-code=72/63 claude-desktop=unknown/unknown"
expect "usage requests on each CLI" "$(calls a get_usage) $(calls b get_usage)" "1 1"
expect "model turns or other input" "$(calls a unexpected) $(calls b unexpected)" "0 0"
expect "email or organization in replies or logs" "$(cat "$RUN/replies.json" "$RUN"/?/daemon.log | grep -cE 'example\.test|org-(a|b|other)' || true)" "0"
echo "PASS"
