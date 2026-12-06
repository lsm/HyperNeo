#!/usr/bin/env bash
# system.health reports the desktop app build beside an isolated daemon.
# Usage: desktop-app-build.sh <absolute-evidence-directory> <name>=<desktop-host-binary>...
# Each host is a desktop-driver-fixture build; it serves the real Desktop control socket.
set -euo pipefail
OUT=${1:?usage: desktop-app-build.sh <absolute-evidence-directory> <name>=<host>...}
shift
[[ "$OUT" = /* ]] || { echo 'Evidence directory must be absolute'; exit 64; }
(($#)) || { echo 'Name at least one desktop host build'; exit 64; }
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$ROOT"
RUN=$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX")
job='' app=''
stop_app() {
  if [[ -n "$app" ]]; then kill -INT "$app" 2>/dev/null || true; wait "$app" 2>/dev/null || true; fi
  app=''
}
cleanup() {
  [[ -z "$job" ]] || kill -TERM "$job" 2>/dev/null || true
  stop_app
  if bash .claude/skills/verify/stop.sh "$RUN" && cp "$RUN/daemon.log" "$OUT/"; then
    rm -rf "$RUN"
  else
    echo "Retained unsaved run at $RUN" >&2
    return 1
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ports=$(bun -e 'const net=require("node:net"); const servers=[net.createServer(),net.createServer()]; Promise.all(servers.map(s=>new Promise(r=>s.listen(0,"127.0.0.1",r)))).then(()=>{console.log(servers.map(s=>s.address().port).join(" "));servers.forEach(s=>s.close())})')
read -r PORT MOCK_PORT <<< "$ports"
[[ "$PORT" != 8399 && "$PORT" != 8499 && "$MOCK_PORT" != 8399 && "$MOCK_PORT" != 8499 ]]
VERIFY_MOCK_PORT="$MOCK_PORT" VERIFY_NORMAL_PRIORITY=1 bash .claude/skills/verify/launch.sh "$PORT" "$RUN" &
job=$!; wait "$job"; job=''
ENVV=(env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT")
health() { "${ENVV[@]}" bun .claude/skills/verify/rpc.ts 'rpc:system.health' '{}' | tee "$OUT/$1.json"; }
health no-app
for entry in "$@"; do
  name=${entry%%=*} host=${entry#*=}
  env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test "$host" "$RUN/data" /usr/bin/false "$PATH" \
    > "$OUT/$name-host.log" 2>&1 &
  app=$!
  for _ in $(seq 150); do grep -qx ready "$OUT/$name-host.log" && break; sleep 0.1; done
  grep -qx ready "$OUT/$name-host.log" || { echo "$name host never got ready"; exit 1; }
  health "$name"
  stop_app
done
git rev-parse HEAD | tee "$OUT/daemon-commit.txt"
