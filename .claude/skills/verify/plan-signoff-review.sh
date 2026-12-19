#!/bin/bash
set -euo pipefail
PORT=${1:?usage: plan-signoff-review.sh <port> <evidence-dir> [before|after]}
EVIDENCE=${2:?usage: plan-signoff-review.sh <port> <evidence-dir> [before|after]}
LABEL=${3:-after}
: "${RUN:?run under with-run.sh}"
VERIFY=.claude/skills/verify
mkdir -p "$EVIDENCE"
trap '"$VERIFY/stop.sh" "$RUN"; cp -R "$RUN/evidence/." "$EVIDENCE/" 2>/dev/null || true' EXIT
(cd packages/web && bun run build >/dev/null)
"$VERIFY/launch.sh" "$PORT" "$RUN"
mkdir -p "$RUN/evidence"
HYPERNEO_DATA_DIR="$RUN/data" node "$VERIFY/plan-signoff-review-web.mjs" "$PORT" "$RUN" "$LABEL"
