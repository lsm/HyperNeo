#!/bin/bash
# with-run.sh — run a command with a fresh hyperneo-verify-* run directory.
#
# Usage: .claude/skills/verify/with-run.sh <command> [args...]
#
# The directory is exported as $RUN and removed when the command exits, fails
# or is interrupted (SIGINT/SIGTERM). Set VERIFY_KEEP_RUN=1 to keep it for
# inspection instead. Helpers may leave $RUN/.preserve-run when evidence cannot
# be saved; the kept path is printed to stderr.
set -euo pipefail
[ $# -gt 0 ] || { echo "usage: with-run.sh <command> [args...]" >&2; exit 64; }
HERE=$(cd "$(dirname "$0")" && pwd)
"$HERE/stop.sh" --sweep
KEEP=${VERIFY_KEEP_RUN:-0}
RUN_ROOT=${TMPDIR:-/tmp}
child=""

cleanup() {
  local status=$? cleanup_failed=0
  trap '' INT TERM
  if [ -n "$child" ]; then
    if "$HERE/stop.sh" --group "$child"; then
      wait "$child" 2>/dev/null || true
    else
      cleanup_failed=1
    fi
  fi
  "$HERE/stop.sh" "$RUN" || cleanup_failed=1
  if [ "$cleanup_failed" = 1 ]; then
    echo "keeping run dir $RUN (cleanup failed)" >&2
    if [ "$status" = 0 ]; then exit 1; fi
    return
  fi
  if [ "$KEEP" = 1 ] || [ -f "$RUN/.preserve-run" ]; then
    echo "keeping run dir $RUN (requested or unsaved evidence)" >&2
  else
    rm -rf "$RUN"
  fi
}
interrupted=0
trap 'interrupted=130' INT
trap 'interrupted=143' TERM
RUN=$(mktemp -d "${RUN_ROOT%/}/hyperneo-verify.XXXXXX")
trap cleanup EXIT
if [ "$interrupted" != 0 ]; then exit "$interrupted"; fi

export RUN VERIFY_RUN_OWNER=$$
set -m
"$@" &
child=$!
trap 'exit 130' INT
trap 'exit 143' TERM
if [ "$interrupted" != 0 ]; then exit "$interrupted"; fi
set +e
wait "$child"
code=$?
set -e
exit "$code"
