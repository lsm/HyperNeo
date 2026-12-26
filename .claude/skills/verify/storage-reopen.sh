#!/bin/bash
# Usage: with-run.sh .claude/skills/verify/storage-reopen.sh <port>
set -euo pipefail
PORT=${1:?usage: storage-reopen.sh <port>}
HERE=.claude/skills/verify
export HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT"
rpc() { bun "$HERE/rpc.ts" "$@"; }
field() { bun -e 'const r=JSON.parse(await Bun.stdin.text()).reply;const v=eval(process.argv[1]);if(v===undefined)throw Error(JSON.stringify(r));console.log(typeof v==="string"?v:JSON.stringify(v))' "$1"; }
read_back() {
  rpc rpc:message.sdkMessages "{\"sessionId\":\"$SESSION\"}" | field 'r.sdkMessages.map((m)=>[m.type,m.message?.content])'
  rpc rpc:session.messages.byStatus "{\"sessionId\":\"$SESSION\",\"status\":\"consumed\"}" | field 'r.messages.map((m)=>[m.uuid,m.status])'
}

"$HERE/launch.sh" "$PORT" "$RUN"
rpc rpc:providers.create '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}' >/dev/null
SESSION=$(rpc rpc:session.create "{\"title\":\"Storage reopen proof\",\"workspacePath\":\"$RUN/home\",\"config\":{\"provider\":\"anthropic\",\"model\":\"sonnet\",\"thinkingLevel\":\"off\"}}" | field r.sessionId)
rpc message.send "{\"to\":\"$SESSION\",\"text\":\"hello from the storage proof\"}" | field r.kind
for _ in $(seq 1 60); do
  rpc rpc:message.sdkMessages "{\"sessionId\":\"$SESSION\"}" | grep -q '"type": *"result"' && break
  sleep 1
done
before=$(read_back)
echo "$before"
grep -q 'hello from the storage proof' <<< "$before"
grep -q '"assistant"' <<< "$before"

"$HERE/stop.sh" "$RUN"
"$HERE/launch.sh" "$PORT" "$RUN"
after=$(read_back)
[ "$before" = "$after" ] || { echo "history changed across restart"; echo "$after"; exit 1; }
"$HERE/stop.sh" "$RUN"
echo "pass: same history before and after reopening the database"
