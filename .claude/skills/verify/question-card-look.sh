#!/usr/bin/env bash
# Screenshot one open Neo choice question in light and dark at phone and desktop widths.
# Usage: question-card-look.sh <absolute-evidence-directory> <label> (never uses 8399).
set -euo pipefail
OUT=${1:?usage: question-card-look.sh <absolute-evidence-directory> <label>}
LABEL=${2:?usage: question-card-look.sh <absolute-evidence-directory> <label>}
[[ "$OUT" = /* ]] || { echo 'Evidence directory must be absolute'; exit 64; }
mkdir -p "$OUT"
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$ROOT"
RUN=$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX")
job=''
cleanup() {
  if [[ -n "$job" ]]; then kill -TERM "$job" 2>/dev/null || true; wait "$job" 2>/dev/null || true; fi
  bash .claude/skills/verify/stop.sh "$RUN" || { echo "Retained run at $RUN" >&2; return 1; }
  rm -rf "$RUN"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ports=$(node -e 'const net=require("node:net"); const servers=[net.createServer(),net.createServer()]; Promise.all(servers.map(s=>new Promise(r=>s.listen(0,"127.0.0.1",r)))).then(()=>{console.log(servers.map(s=>s.address().port).join(" "));servers.forEach(s=>s.close())})')
read -r PORT MOCK_PORT <<< "$ports"
[[ "$PORT" != 8399 && "$MOCK_PORT" != 8399 ]]
VERIFY_MOCK_PORT="$MOCK_PORT" VERIFY_NORMAL_PRIORITY=1 bash .claude/skills/verify/launch.sh "$PORT" "$RUN" &
job=$!; wait "$job"; job=''
HYPERNEO_DATA_DIR="$RUN/data" node .claude/skills/verify/question-card-look.mjs "$PORT" "$RUN" "$OUT" "$LABEL" &
job=$!; wait "$job"; job=''
