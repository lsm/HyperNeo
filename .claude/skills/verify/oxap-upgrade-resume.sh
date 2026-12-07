#!/usr/bin/env bash
set -euo pipefail
EVIDENCE=$1 OLD_REF=$2 OLD_BINARY=$3 NEW_BINARY=$4 MODEL=$5 SIGNED_IN_HOME=$6
[[ "$EVIDENCE" = /* && "$OLD_BINARY" = /* && "$NEW_BINARY" = /* && "$SIGNED_IN_HOME" = /* ]] || { echo 'Paths must be absolute'; exit 2; }
ROOT=$(git rev-parse --show-toplevel)
CODEX=$(command -v codex)
COPILOT=$(command -v copilot)
mkdir "$EVIDENCE"
RUN=$(mktemp -d "${TMPDIR:-/private/tmp}/hyperneo-upgrade-XXXXXX")
RUN=$(cd "$RUN" && pwd -P)
finish() {
  STATUS=$?
  trap - EXIT
  cp -R "$RUN/evidence/." "$EVIDENCE/" 2>/dev/null || true
  cp "$RUN"/*.log "$EVIDENCE/" 2>/dev/null || true
  [[ -d "$RUN/data/oap" ]] && cp -R "$RUN/data/oap" "$EVIDENCE/oap"
  printf '{"exitCode":%s}\n' "$STATUS" > "$EVIDENCE/run-status.json"
  rm -rf "$RUN"
  echo "Evidence saved: $EVIDENCE; temporary daemon data removed"
  exit "$STATUS"
}
trap finish EXIT
mkdir -p "$RUN/home" "$RUN/tmp" "$RUN/bin" "$RUN/evidence" "$RUN/old" "$RUN/copilot-home"
cp "$ROOT/.claude/skills/verify/gh-stub.sh" "$RUN/bin/gh"
chmod 700 "$RUN/bin/gh"
cp "$SIGNED_IN_HOME/.copilot/config.json" "$RUN/copilot-home/config.json"
printf '#!/bin/sh\nunset CODEX_HOME\nHOME=%q exec %q "$@"\n' "$SIGNED_IN_HOME" "$CODEX" > "$RUN/codex"
printf '#!/bin/sh\nHOME=%q COPILOT_HOME=%q PATH=%q exec %q "$@"\n' "$SIGNED_IN_HOME" "$RUN/copilot-home" "$PATH" "$COPILOT" > "$RUN/copilot"
chmod 700 "$RUN/codex" "$RUN/copilot"
git -C "$ROOT" archive "$OLD_REF" | tar -x -C "$RUN/old"
for modules in "$ROOT"/node_modules "$ROOT"/packages/*/node_modules; do
  ln -s "$modules" "$RUN/old/${modules#"$ROOT"/}"
done
cp "$ROOT/.claude/skills/verify/oxap-upgrade-resume.ts" "$RUN/old/.claude/skills/verify/"
proof() {
  local dir=$1 phase=$2 binary=$3
  (cd "$dir" && env -i HOME="$RUN/home" PATH="$RUN/bin:$PATH" TMPDIR="$RUN/tmp" NODE_ENV=test \
    HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=warn \
    bun .claude/skills/verify/oxap-upgrade-resume.ts "$phase" "$binary" \
    "$(shasum -a 256 "$binary" | cut -d' ' -f1)" "$RUN/codex" "$RUN/copilot" "$MODEL" "$RUN" \
    > "$RUN/$phase.log" 2>&1)
  echo "$phase exit=$?"
}
proof "$RUN/old" before "$OLD_BINARY"
proof "$ROOT" after "$NEW_BINARY"
