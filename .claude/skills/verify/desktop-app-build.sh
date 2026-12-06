#!/usr/bin/env bash
# system.health reports the desktop app build beside an isolated daemon.
# Usage: desktop-app-build.sh <absolute-evidence-directory> <current-host> <stale-host> <old-host>
# Each host is a desktop-driver-fixture build serving the real Desktop control socket:
# current is built from this checkout, stale from it with HYPERNEO_BUILD_COMMIT set to
# another commit, old from a commit before the build request existed.
set -euo pipefail
OUT=${1:?usage: desktop-app-build.sh <absolute-evidence-directory> <current> <stale> <old>}
[[ "$OUT" = /* && $# = 4 ]] || { echo 'usage: desktop-app-build.sh <absolute-evidence-directory> <current> <stale> <old>'; exit 64; }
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
# Test daemons skip the runtime advert Desktop uses to recognize its daemon; write the one a real daemon writes.
bun -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({pid: +process.argv[2], port: +process.argv[3], startedAt: Date.now()}))' \
  "$RUN/data/runtime.json" "$(cat "$RUN/daemon.pid")" "$PORT"
ENVV=(env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" VERIFY_PORT="$PORT")
health() { "${ENVV[@]}" bun .claude/skills/verify/rpc.ts 'rpc:system.health' '{}' > "$OUT/$1.json"; }
health no-app
for name in current stale old; do
  case $name in current) host=$2 ;; stale) host=$3 ;; old) host=$4 ;; esac
  env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test "$host" "$RUN/data" /usr/bin/false "$PATH" \
    > "$OUT/$name-host.log" 2>&1 &
  app=$!
  for _ in $(seq 150); do grep -qx ready "$OUT/$name-host.log" && break; sleep 0.1; done
  grep -qx ready "$OUT/$name-host.log" || { echo "$name host never got ready"; exit 1; }
  health "$name"
  stop_app
done
bun -e '
const [out, daemon] = process.argv.slice(1);
const app = (name) => {
  const read = JSON.parse(require("node:fs").readFileSync(`${out}/${name}.json`, "utf8"));
  return (read.reply ?? read).desktopApp;
};
const seen = Object.fromEntries(["no-app", "current", "stale", "old"].map((name) => [name, app(name)]));
for (const [name, value] of Object.entries(seen)) console.log(`${name}: ${JSON.stringify(value)}`);
const ok =
  seen["no-app"] === null &&
  seen.current?.commit === daemon && seen.current.matchesDaemon === true &&
  /^[0-9a-f]{40}$/.test(seen.stale?.commit ?? "") && seen.stale.commit !== daemon && seen.stale.matchesDaemon === false &&
  seen.old?.commit === null && seen.old.matchesDaemon === false;
console.log(`daemon commit: ${daemon}`);
console.log(`desktop app build journey: ${ok ? "PASS" : "FAIL"}`);
process.exit(ok ? 0 : 1);
' "$OUT" "$(git rev-parse HEAD)"
