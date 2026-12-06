#!/bin/bash
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
fixture=$(mktemp -d "${TMPDIR:-/tmp}/verify-sweep-check.XXXXXX")
export VERIFY_SWEEP_PS=$(command -v ps) VERIFY_SWEEP_ROWS="$fixture/rows"
groups=()
cleanup() {
  for group in "${groups[@]}"; do
    kill -TERM -- "-$group" 2>/dev/null || true
    wait "$group" 2>/dev/null || true
  done
  rm -rf "$fixture"
}
trap cleanup EXIT
set -m

# Signals go to real processes. Only the sweep's process snapshot is simulated.
for _ in orphan-daemon orphan-mock owned young unrelated legacy legacy-mock orphan-watch; do
  bash -c 'sleep 300 & echo $!; wait' > "$fixture/child.${#groups[@]}" &
  groups+=("$!")
done
for _ in $(seq 1 100); do
  [ ! -s "$fixture/child.7" ] || break
  sleep 0.05
done
child=$(cat "$fixture/child.0")
legacy_daemon_child=$(cat "$fixture/child.5")
legacy_mock_child=$(cat "$fixture/child.6")
kill -0 "$child" "$legacy_daemon_child" "$legacy_mock_child"
cat > "$VERIFY_SWEEP_ROWS" <<ROWS
$UID $$ 1 $$ 05:00:00 S bash
$UID ${groups[0]} 1 ${groups[0]} 03:00:00 S hyperneo-verify:0:daemon run packages/cli/main.ts --port 9301 --host 127.0.0.1 --db-path /tmp/hyperneo-verify.sample/data/daemon.db
$UID ${groups[1]} 1 ${groups[1]} 01-00:00:00 S hyperneo-verify:0:mock-api .claude/skills/verify/mock-api.ts
$UID ${groups[2]} 1 ${groups[2]} 04:00:00 S hyperneo-verify:$$:mock-api .claude/skills/verify/mock-api.ts
$UID ${groups[3]} 1 ${groups[3]} 02:59:59 S hyperneo-verify:0:mock-api .claude/skills/verify/mock-api.ts
$UID ${groups[4]} 1 ${groups[4]} 04:00:00 S bun run packages/cli/main.ts --port 8399 --host 127.0.0.1 --db-path /tmp/other/data/daemon.db
$UID ${groups[5]} 1 ${groups[5]} 04:00:00 S bun run packages/cli/main.ts --port 9302 --host 127.0.0.1 --db-path /tmp/hyperneo-verify.legacy/data/daemon.db
$UID ${groups[6]} 1 ${groups[6]} 04:00:00 S bun .claude/skills/verify/mock-api.ts
$UID ${groups[7]} 1 ${groups[7]} 04:00:00 S hyperneo-verify:0:watch /repo/.claude/skills/verify/launch.sh --watch-owner
ROWS
cat > "$fixture/ps" <<'PS'
#!/bin/bash
if [ "$1" = -wwaxo ]; then
  cat "$VERIFY_SWEEP_ROWS"
else
  exec "$VERIFY_SWEEP_PS" "$@"
fi
PS
chmod +x "$fixture/ps"
PATH="$fixture:$PATH" "$HERE/with-run.sh" true
survivors=0
for pid in "${groups[0]}" "${groups[1]}" "${groups[5]}" "${groups[6]}" "${groups[7]}" \
  "$child" "$legacy_daemon_child" "$legacy_mock_child"; do
  if ps -p "$pid" -o stat= | awk '$1 !~ /^Z/ {live=1} END {exit !live}'; then
    survivors=$((survivors + 1))
  fi
done
protected=0
for pid in "${groups[2]}" "${groups[3]}" "${groups[4]}"; do
  if kill -0 "$pid" 2>/dev/null; then protected=$((protected + 1)); fi
done
printf 'sweep: orphan_survivors=%s protected_survivors=%s\n' "$survivors" "$protected"
[ "$survivors" = 0 ] && [ "$protected" = 3 ]
