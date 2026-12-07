#!/usr/bin/env bash
set -euo pipefail

file=packages/daemon/src/lib/neo/operations.ts
run=$(mktemp -d)
trap 'rm -rf "$run"' EXIT
export HOME="$run" NODE_ENV=test
matched=0
failed=0
while read -r name runner; do
  if output=$(bun run system-map routes "$file" "$runner" 2>&1); then
    printf '%s\n' "$output"
    if printf '%s\n' "$output" | awk -v name="$name" '
      $1 == name && $2 == "inputs:" { route = 1 }
      /^  .*\[(pure|effect)\]/ {
        if (++stages == 1 && /outputs: "result:admission"/) admission = 1
      }
      END { exit !(route && admission && stages >= 2) }
    '; then
      matched=$((matched + 1))
    else
      failed=1
    fi
  else
    code=$?
    printf '%s: routes exit=%s\n%s\n' "$name" "$code" "$output"
    failed=1
  fi
done <<'ROUTES'
neo.snapshot readNeoSnapshot
neo.restart restartNeo
neo.open openNeo
neo.pack.read readNeoPack
neo.session.link linkNeoSession
neo.front.set setNeoFront
neo.matter.history readNeoMatterHistory
neo.todo.retarget retargetNeoTodo
ROUTES
printf 'Named Neo routes with admission first: %s/8\n' "$matched"
exit "$failed"
