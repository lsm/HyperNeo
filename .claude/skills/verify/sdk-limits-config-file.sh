#!/usr/bin/env bash
# sdk-limits-config-file.sh — prove config.json's sdkAcp limits reach the real
# stream-silence watchdog.
#
# Usage: sdk-limits-config-file.sh /absolute/fresh/evidence-dir [--no-file]
# Runs deferred-startup-retry.ts in stall mode with the silence timeout set only
# in $HYPERNEO_DATA_DIR/config.json (no HYPERNEO_SDK_STREAM_SILENCE_TIMEOUT_MS).
# The helper waits 20 s for the stall notice, so it passes only if the file's
# 2 s value is in effect; --no-file is the baseline that must fail (180 s default).
set -euo pipefail
EVIDENCE=${1:?usage: sdk-limits-config-file.sh /absolute/evidence-dir [--no-file]}
MODE=${2:-}
HERE=$(cd "$(dirname "$0")" && pwd)
[[ "$EVIDENCE" = /* ]] || { echo 'Evidence directory must be absolute'; exit 2; }
if [[ "$(uname)" = Darwin ]]; then bash "$HERE/resource-check.sh"; fi
mkdir "$EVIDENCE"
RUN=$(mktemp -d "${TMPDIR:-/private/tmp}/hyperneo-sdk-config-XXXXXX")
RUN=$(cd "$RUN" && pwd -P)
finish() {
  STATUS=$?
  trap - EXIT
  cp -R "$RUN/evidence/." "$EVIDENCE/" 2>/dev/null || true
  cp "$RUN/proof.log" "$EVIDENCE/proof.log" || true
  printf '{"exitCode":%s}\n' "$STATUS" > "$EVIDENCE/run-status.json"
  rm -rf "$RUN"
  exit "$STATUS"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$RUN/home" "$RUN/tmp" "$RUN/bin" "$RUN/data" "$RUN/evidence"
if [[ "$MODE" != --no-file ]]; then
  echo '{ "sdkAcp": { "sdkStreamSilenceTimeoutMs": 2000 } }' > "$RUN/data/config.json"
  cp "$RUN/data/config.json" "$RUN/evidence/config.json"
fi
cd "$HERE/../../.."
env -i HOME="$RUN/home" PATH="$RUN/bin:$PATH" TMPDIR="$RUN/tmp" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" HYPERNEO_USE_DEV_PROXY=1 \
  HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS=15000 LOG_LEVEL=warn \
  bun .claude/skills/verify/deferred-startup-retry.ts "$RUN" stall > "$RUN/proof.log" 2>&1
