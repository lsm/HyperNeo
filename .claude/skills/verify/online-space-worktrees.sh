#!/bin/bash
set -uo pipefail
cd "$(dirname "$0")/../../.." || exit 1
if lsof -nP -iTCP:8000 -sTCP:LISTEN >/dev/null 2>&1; then echo "port 8000 is busy"; exit 1; fi
RUN=$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-space-worktrees.XXXXXX")
clean=(env -i HOME="$RUN" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test
  HYPERNEO_USE_DEV_PROXY=1 HYPERNEO_TEST_DISABLE_SANDBOX=1)

branches() { git for-each-ref --format='%(refname:short)' 'refs/heads/space/*'; }
worktrees() { git worktree list --porcelain | sed -n 's/^worktree \(.*daemon-worktrees.*\)/\1/p'; }
added() { comm -13 <(echo "$2" | sort) <("$1" | sort); }
old_branches=$(branches)
old_worktrees=$(worktrees)

"${clean[@]}" bun .claude/skills/verify/mock-api.ts >"$RUN/mock-api.log" 2>&1 &
mock=$!
cleanup() {
  kill "$mock"
  for w in $(added worktrees "$old_worktrees"); do git worktree remove --force "$w"; done
  for b in $(added branches "$old_branches"); do git branch -q -D "$b"; done
  rm -rf "$RUN"
}
trap cleanup EXIT

failed=0
for pass in 1 2; do
  (cd packages/daemon && "${clean[@]}" node_modules/.bin/vitest run \
    --config vitest.online.config.ts tests/online/space/task-agent-skills.test.ts) >"$RUN/pass$pass.log" 2>&1
  code=$?
  w=$(added worktrees "$old_worktrees" | grep -c .)
  b=$(added branches "$old_branches" | grep -c .)
  echo "pass $pass: vitest exit=$code leftover worktrees=$w leftover space/ branches=$b"
  grep -E '^ +Tests ' "$RUN/pass$pass.log"
  grep -m1 -E 'cannot delete branch|was not spawned within' "$RUN/pass$pass.log"
  [ "$code$w$b" = 000 ] || failed=1
done
echo "result=$failed"
exit "$failed"
