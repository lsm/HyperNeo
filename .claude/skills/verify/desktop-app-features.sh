#!/usr/bin/env bash
# The daemon reads the feature list a Desktop host reports in its build reply.
# Usage: desktop-app-features.sh <absolute-evidence-directory> <current-host> <old-host>
# Each host is a desktop-driver-fixture build serving the real Desktop control socket:
# current is built from this checkout, old from a commit before the feature list existed.
set -euo pipefail
OUT=${1:?usage: desktop-app-features.sh <absolute-evidence-directory> <current> <old>}
[[ "$OUT" = /* && $# = 3 ]] || { echo 'usage: desktop-app-features.sh <absolute-evidence-directory> <current> <old>'; exit 64; }
mkdir -p "$OUT"
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
RUN=$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-features.XXXXXX")
app=''
cleanup() {
  if [[ -n "$app" ]]; then kill -INT "$app" 2>/dev/null || true; wait "$app" 2>/dev/null || true; fi
  rm -rf "$RUN"
}
trap cleanup EXIT
for name in current old; do
  case $name in current) host=$2 ;; old) host=$3 ;; esac
  rm -rf "$RUN/data" && mkdir -p "$RUN/data" "$RUN/home"
  env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test "$host" "$RUN/data" /usr/bin/false "$PATH" \
    > "$OUT/$name-host.log" 2>&1 &
  app=$!
  for _ in $(seq 150); do grep -qx ready "$OUT/$name-host.log" && break; sleep 0.1; done
  grep -qx ready "$OUT/$name-host.log" || { echo "$name host never got ready"; exit 1; }
  env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test bun "$ROOT/.claude/skills/verify/desktop-app-features.ts" "$RUN/data" > "$OUT/$name.json"
  kill -INT "$app"; wait "$app" 2>/dev/null || true; app=''
done
bun -e '
const out = process.argv[1];
const read = (name) => JSON.parse(require("node:fs").readFileSync(`${out}/${name}.json`, "utf8"));
const current = read("current"), old = read("old");
console.log(`current: ${JSON.stringify(current)}`);
console.log(`old: ${JSON.stringify(old)}`);
const ok = /^[0-9a-f]{40}$/.test(current?.commit ?? "") && JSON.stringify(current.features) === "[\"targetVisible\"]" &&
  /^[0-9a-f]{40}$/.test(old?.commit ?? "") && JSON.stringify(old.features) === "[]";
console.log(`desktop app features journey: ${ok ? "PASS" : "FAIL"}`);
process.exit(ok ? 0 : 1);
' "$OUT"
