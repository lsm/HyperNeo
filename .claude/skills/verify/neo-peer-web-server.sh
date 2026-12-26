#!/bin/bash
set -euo pipefail

port=${1:?supply a free loopback port}
output=${2:?supply an absolute evidence directory}
mode=${3:-source}
[[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 && "$port" != 8399 ]]
[[ "$output" = /* ]]
if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port $port is busy" >&2
  exit 1
fi

mkdir -p "$output"
run=$(mktemp -d "$output/peer.XXXXXX")
pid=
cleanup() {
  local result=$? daemon_exit=0
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || daemon_exit=$?
  fi
  rm -rf "$run"
  printf '%s daemon_exit=%s\n' "$mode" "$daemon_exit"
  if [ "$result" = 0 ] && [ "$daemon_exit" != 0 ]; then exit 1; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$run"/{home,data,workspace,tmp,bin,evidence}
cp .claude/skills/verify/gh-stub.sh "$run/bin/gh"
db="$run/data/daemon.db"
args=(--port "$port" --host 127.0.0.1 --db-path "$db" --workspace "$run/workspace")
case "$mode" in
  source) launch=(bun run packages/cli/main.ts "${args[@]}") ;;
  embedded) launch=("${VERIFY_PEER_BINARY:?supply the compiled CLI}" "${args[@]}") ;;
  dev) launch=(bun -e '
    import { getConfig } from "./packages/daemon/src/config.ts";
    import { loadExtensionSettings } from "./packages/daemon/src/lib/space-module-loader.ts";
    import { startDevServer } from "./packages/cli/src/dev-server.ts";
    await loadExtensionSettings();
    await startDevServer(getConfig({ host: "127.0.0.1", port: Number(process.env.VERIFY_PORT) }));
  ') ;;
  *) echo "Unknown server mode: $mode" >&2; exit 1 ;;
esac
env -i PATH="$run/bin:$PATH" HOME="$run/home" TMPDIR="$run/tmp" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$run/data" DB_PATH="$db" \
  HYPERNEO_WORKSPACE_PATH="$run/workspace" VERIFY_PORT="$port" \
  "${launch[@]}" > "$output/$mode-daemon.log" 2>&1 &
pid=$!

base="http://127.0.0.1:$port"
for _ in {1..120}; do
  kill -0 "$pid"
  if curl -fsL "$base/neo/" -o "$run/neo.html"; then break; fi
  sleep 0.25
done
grep -qF '<div id="root">' "$run/neo.html"

checks=1
request() {
  local label=$1 expected=$2 path=$3
  shift 3
  response_status=$(curl -sS --max-time 5 -w '%{http_code}' -o "$run/reply" "$@" "$base$path")
  printf '%s %s status=%s expected=%s\n' "$mode" "$label" "$response_status" "$expected"
  [[ "$response_status" =~ ^($expected)$ ]]
  checks=$((checks + 1))
}
json=(-H 'content-type: application/json')
message='{"requestId":"f7442ce0-4357-4ac0-ad53-e604c57f12d4","content":"Hello"}'

request malformed-pair 400 /neo-peer/pair "${json[@]}" -d '{}'
jq -e '.error == "invalid_request"' "$run/reply" >/dev/null
request unknown-invite 401 /neo-peer/pair "${json[@]}" -d '{"code":"unknown-invitation"}'
jq -e '.error == "invalid_invite"' "$run/reply" >/dev/null
request anonymous-message 401 /neo-peer/message "${json[@]}" -d "$message"
jq -e '.error == "invalid_credential"' "$run/reply" >/dev/null

code=$(openssl rand -hex 16)
invite_hash=$(printf '%s' "$code" | openssl dgst -sha256 | awk '{print $NF}')
sqlite3 -cmd '.timeout 5000' "$db" "INSERT INTO neo_peers (id,name,invite_hash,expires_at)
  VALUES ('proof-peer','Proof peer','$invite_hash',(unixepoch() + 600) * 1000)"
invitation=$(jq -nc --arg code "$code" '{code:$code}')
request cross-origin-pair 403 /neo-peer/pair "${json[@]}" -d "$invitation" \
  -H 'origin: https://other.example'
request valid-invite 200 /neo-peer/pair "${json[@]}" -d "$invitation"
credential=$(jq -er '.credential | select(test("^[0-9a-f]{64}$"))' "$run/reply")
request replayed-invite 401 /neo-peer/pair "${json[@]}" -d "$invitation"
jq -e '.error == "invalid_invite"' "$run/reply" >/dev/null
request paired-message '200|503' /neo-peer/message "${json[@]}" -d "$message" \
  -H "authorization: Bearer $credential"
jq -e --arg status "$response_status" '
  if $status == "200" then .accepted == true else .error == "recipient_unavailable" end
' "$run/reply" >/dev/null
request peer-owner-socket 401 /ws -I -H "authorization: Bearer $credential"
printf '%s checks=%s\n' "$mode" "$checks"
