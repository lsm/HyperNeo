#!/bin/bash
# First-run setup token on an isolated CLI daemon: owner-only token file,
# one browser grant, refusal after, a used link staying dead across reset-human without
# a restart, and a fresh link after a restart. Exits 1 if any expectation fails.
# Usage: setup-link.sh <port> [--web | --cli] (never 8399). Tokens are never echoed.
set -euo pipefail
PORT=${1:?usage: setup-link.sh <port>}
WEB=${2:-}
TLS_PORT=$((PORT + 1))
PORTS=("$PORT")
[ "$WEB" = --web ] && PORTS+=("$TLS_PORT")
for p in "${PORTS[@]}"; do
  [ "$p" = 8399 ] && { echo "refusing 8399"; exit 1; }
  lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 && { echo "port $p is busy"; exit 1; }
done
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
RUN=$(mktemp -d "${TMPDIR:-/tmp}/setup-link.XXXXXX")
mkdir -p "$RUN/home" "$RUN/data"
ENV=(env -i HOME="$RUN/home" PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin"
  TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data")
BASE="http://127.0.0.1:$PORT"
PID=
FRONT=
FAILED=0
cd "$ROOT"
cleanup() {
  [ -z "$PID" ] || kill "$PID" 2>/dev/null || true
  [ -z "$FRONT" ] || kill "$FRONT" 2>/dev/null || true
  wait 2>/dev/null
  rm -rf "$RUN"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
check() {
  if [ "$2" = "$3" ]; then echo "PASS $1: $3"; else echo "FAIL $1: expected '$2', got '$3'"; FAILED=1; fi
}
start() {
  "${ENV[@]}" bun run packages/cli/main.ts --port "$PORT" --host 127.0.0.1 \
    --db-path "$RUN/data/daemon.db" < /dev/null > "$RUN/daemon-$1.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 120); do curl -fs -o /dev/null "$BASE/" && break; sleep 1; done
  for _ in $(seq 1 30); do [ -S "$RUN/data/session-door.sock" ] && break; sleep 1; done
}
stop() { kill "$PID"; wait "$PID" 2>/dev/null || true; PID=; }
link_token() { cat "$RUN/data/setup-token" 2>/dev/null || true; }
setup() {
  local code
  code=$(curl -s -D "$RUN/headers" -o "$RUN/body" -w '%{http_code}' -X POST "$BASE/setup" \
    -H 'content-type: application/json' -H "origin: $BASE" -d "{\"token\":\"$1\"}")
  echo "$code $(python3 -c "import json;b=json.load(open('$RUN/body'));print(b.get('kind') or b.get('error'))")"
}
ws() { curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$BASE/ws" -H 'Connection: Upgrade' \
  -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  -H "origin: $BASE" ${1:+-H "cookie: $1"} || true; }
rpc() {
  "${ENV[@]}" VERIFY_PORT="$PORT" VERIFY_ORIGIN="$BASE" VERIFY_CREDENTIAL="${COOKIE#*=}" \
    bun .claude/skills/verify/rpc.ts "$@"
}
owners() { sqlite3 -readonly "$RUN/data/daemon.db" \
  "SELECT count(*) FROM paired_devices WHERE kind='human' AND owner=1 AND revoked_at IS NULL"; }
non_owners() { sqlite3 -readonly "$RUN/data/daemon.db" \
  "SELECT count(*) FROM paired_devices WHERE kind='human' AND owner=0 AND revoked_at IS NULL AND id NOT LIKE 'local-rpc:%' AND id NOT LIKE 'agent-read:%'"; }
reset_human() {
  "${ENV[@]}" HYPERNEO_SESSION_DOOR="$RUN/data/session-door.sock" bun run packages/cli/main.ts \
    devices reset-human | python3 -c "import json,sys;print(json.load(sys.stdin)['ok'])"
}

if [ "$WEB" = --cli ]; then
  CLI=(bun run packages/cli/main.ts)
  if ! "${ENV[@]}" "${CLI[@]}" --help | grep -q 'hyperneo open \[--print\]'; then
    echo 'FAIL CLI help advertises hyperneo open --print'
    exit 1
  fi
  start cli
  mkdir "$RUN/bin"
  cat > "$RUN/bin/open" <<'EOF'
#!/bin/sh
printf '%s\n' "$1" > "$OPENER_LOG"
exit "${OPENER_EXIT:-0}"
EOF
  chmod +x "$RUN/bin/open"
  cp "$RUN/bin/open" "$RUN/bin/xdg-open"
  open_cli() {
    "${ENV[@]}" PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin" \
      OPENER_LOG="$RUN/browser-link" DISPLAY=:1 "${CLI[@]}" "$@"
  }
  anonymous=$(curl -s --unix-socket "$RUN/data/session-door.sock" -o /dev/null -w '%{http_code}' \
    -H 'content-type: application/json' -d '{"sender":"cli","name":"device.setup.link","input":{}}' http://localhost/)
  check 'session socket requires a local credential' 401 "$anonymous"
  print_link=$(open_cli open --print) || { echo 'FAIL hyperneo open --print'; exit 1; }
  TOKEN=${print_link#"$BASE/setup#"}
  if [[ ! "$TOKEN" =~ ^[A-Za-z0-9_-]{43}$ ]]; then
    echo 'FAIL print returns the daemon setup URL'
    exit 1
  fi
  echo 'PASS print returns the daemon setup URL'
  check 'print skips the opener' absent "$([ -e "$RUN/browser-link" ] && echo present || echo absent)"
  opened_stdout=$(open_cli open) || { echo 'FAIL hyperneo open'; exit 1; }
  check 'open passes the link to the browser command' yes "$([ "$(cat "$RUN/browser-link")" = "$print_link" ] && echo yes || echo no)"
  check 'open leaves stdout empty' 0 "${#opened_stdout}"
  fallback_link=$("${ENV[@]}" PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin" \
    OPENER_LOG="$RUN/browser-link" OPENER_EXIT=1 DISPLAY=:1 "${CLI[@]}" open) || {
    echo 'FAIL browser failure fallback'; exit 1;
  }
  check 'failed browser command prints the link' yes "$([ "$fallback_link" = "$print_link" ] && echo yes || echo no)"
  rm "$RUN/browser-link"
  ssh_link=$("${ENV[@]}" SSH_CONNECTION='synthetic' "${CLI[@]}" open) || { echo 'FAIL SSH fallback'; exit 1; }
  check 'SSH prints the link' yes "$([ "$ssh_link" = "$print_link" ] && echo yes || echo no)"
  check 'daemon prints the exact setup hint once' 1 "$(grep -Fxc 'Run hyperneo open to finish setup.' "$RUN/daemon-cli.log" || true)"
  check 'daemon output omits the setup token' 0 "$(grep -Fc "$TOKEN" "$RUN/daemon-cli.log" || true)"
  printf '%s\n' "$print_link" > "$RUN/cli-link"
  env -i HOME="$RUN/home" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test \
    PATH="$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin" \
    NODE_PATH="${NODE_PATH:-/opt/homebrew/lib/node_modules/@playwright/cli/node_modules}" \
    VERIFY_BROWSER="${VERIFY_BROWSER:-}" \
    node .claude/skills/verify/first-run-setup-web.mjs "$PORT" "$RUN" --cli
  later_link=$(open_cli open --print) || { echo 'FAIL open after owner setup'; exit 1; }
  LATER=${later_link#"$BASE/setup#"}
  check 'after owner setup open returns a fresh device link' yes "$([[ "$LATER" =~ ^[A-Za-z0-9_-]{43}$ && "$LATER" != "$TOKEN" ]] && echo yes || echo no)"
  printf '%s\n' "$later_link" > "$RUN/later-link"
  env -i HOME="$RUN/home" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test \
    PATH="$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin" \
    NODE_PATH="${NODE_PATH:-/opt/homebrew/lib/node_modules/@playwright/cli/node_modules}" \
    VERIFY_BROWSER="${VERIFY_BROWSER:-}" \
    node .claude/skills/verify/first-run-setup-web.mjs "$PORT" "$RUN" --later
  check 'device link adds one non-owner human' 1 "$(non_owners)"
  check 'active owners' 1 "$(owners)"
  stale_link=$(open_cli open --print) || { echo 'FAIL second device link'; exit 1; }
  sleep 61
  check 'device link after 60 seconds' '401 invalid_token' "$(setup "${stale_link#"$BASE/setup#"}")"
  pre_off=$(open_cli open --print) || { echo "FAIL device link before terminal approval off"; exit 1; }
  check 'terminal approval off' False "$("${ENV[@]}" VERIFY_PORT="$PORT" VERIFY_ORIGIN="$BASE" \
    bun .claude/skills/verify/rpc.ts device.pair.terminal_approval.set '{"enabled":false}' |
    python3 -c 'import json,sys;print(json.load(sys.stdin)["reply"].get("enabled"))')"
  off_status=0
  off=$(open_cli open --print 2> "$RUN/off.err") || off_status=$?
  check 'CLI refuses with terminal approval off' 1 "$off_status"
  check 'refusal leaves stdout empty' 0 "${#off}"
  check 'device link minted before terminal approval went off' '401 invalid_token' "$(setup "${pre_off#"$BASE/setup#"}")"
  check 'daemon output omits the device link token' 0 "$(grep -Fc -e "$LATER" "$RUN/daemon-cli.log" || true)"
  check 'reset-human' True "$(reset_human)"
  reset_status=0
  after_reset=$(open_cli open --print 2> "$RUN/after-reset.err") || reset_status=$?
  check 'CLI refuses before restart after reset' 1 "$reset_status"
  check 'reset refusal leaves stdout empty' 0 "${#after_reset}"
  stop
  start cli-reset
  reset_link=$(open_cli open --print) || { echo 'FAIL open after restart'; exit 1; }
  RESET_TOKEN=${reset_link#"$BASE/setup#"}
  check 'restart after reset returns a fresh setup link' yes "$([[ "$RESET_TOKEN" =~ ^[A-Za-z0-9_-]{43}$ && "$RESET_TOKEN" != "$TOKEN" ]] && echo yes || echo no)"
  check 'restarted daemon prints the exact setup hint once' 1 "$(grep -Fxc 'Run hyperneo open to finish setup.' "$RUN/daemon-cli-reset.log" || true)"
  check 'restarted daemon output omits the setup token' 0 "$(grep -Fc "$RESET_TOKEN" "$RUN/daemon-cli-reset.log" || true)"
  check 'new link grants the owner' '200 human' "$(setup "$RESET_TOKEN")"
  stop
  check 'daemon stopped' 0 "$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN | wc -l | tr -d ' ')"
  exit "$FAILED"
fi

if [ "$WEB" = --web ]; then
  ENV+=(HYPERNEO_PAIRING_V2=on)
  start web
  "${ENV[@]}" bun .claude/skills/verify/tls-front.ts "$TLS_PORT" "$PORT" "$RUN/tls" \
    > "$RUN/tls.log" 2>&1 &
  FRONT=$!
  for _ in $(seq 1 20); do
    curl -kfs -o /dev/null "https://127.0.0.1:$TLS_PORT/setup" && break
    sleep 1
  done
  env -i HOME="$RUN/home" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test \
    PATH="$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin" \
    NODE_PATH="${NODE_PATH:-/opt/homebrew/lib/node_modules/@playwright/cli/node_modules}" \
    VERIFY_BROWSER="${VERIFY_BROWSER:-}" \
    node .claude/skills/verify/first-run-setup-web.mjs "$TLS_PORT" "$RUN"
  check "name saved by the setup page" "Setup browser" "$(sqlite3 -readonly "$RUN/data/daemon.db" \
    "SELECT name FROM paired_devices WHERE kind='human' AND owner=1 AND revoked_at IS NULL")"
  exit "$FAILED"
fi

start 1
TOKEN=$(link_token)
check "new daemon writes a setup token" 43 "${#TOKEN}"
check "setup-token file mode" 600 "$(stat -f '%Lp' "$RUN/data/setup-token" 2>/dev/null || stat -c '%a' "$RUN/data/setup-token")"
check "WebSocket before setup" 401 "$(ws)"
check "wrong token" "401 invalid_token" "$(setup AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA)"
check "file token" "200 human" "$(setup "$TOKEN")"
COOKIE=$(sed -n 's/^set-cookie: \(hyperneo_device=[^;]*\).*/\1/Ip' "$RUN/headers" | tr -d '\r')
check "WebSocket with the setup cookie" 101 "$(ws "$COOKIE")"
check "active owners" 1 "$(owners)"
check "rename the setup browser through RPC" True "$(rpc device.rename '{"name":"  Work browser  "}' |
  python3 -c 'import json,sys;print(json.load(sys.stdin)["reply"].get("ok",False))')"
check "current device name after rename" "Work browser" "$(rpc device.list |
  python3 -c 'import json,sys;print(next(d["name"] for d in json.load(sys.stdin)["reply"]["devices"] if d["current"]))')"
check "setup-token file after the grant" absent "$([ -e "$RUN/data/setup-token" ] && echo present || echo absent)"
check "same link again" "409 has_owner" "$(setup "$TOKEN")"
check "token in daemon output" 0 "$(grep -c "$TOKEN" "$RUN/daemon-1.log" || true)"
check "token in data dir outside setup-token" 0 "$(grep -rl --exclude=setup-token "$TOKEN" "$RUN/data" 2>/dev/null | wc -l | tr -d ' ')"
check "reset-human" True "$(reset_human)"
check "used link after reset, no restart" "401 invalid_token" "$(setup "$TOKEN")"
check "active owners after reset" 0 "$(owners)"
stop
start 2
NEXT=$(link_token)
check "restart after reset writes a new token" yes "$([ ${#NEXT} = 43 ] && [ "$NEXT" != "$TOKEN" ] && echo yes || echo no)"
check "old link after restart" "401 invalid_token" "$(setup "$TOKEN")"
check "new link" "200 human" "$(setup "$NEXT")"
check "new link again" "409 has_owner" "$(setup "$NEXT")"
check "active owners" 1 "$(owners)"
stop
start 3
check "restart with an owner leaves no setup-token file" absent "$([ -e "$RUN/data/setup-token" ] && echo present || echo absent)"
[ "$FAILED" = 0 ] && echo "setup-link: all checks passed" || echo "setup-link: FAILED"
exit "$FAILED"
