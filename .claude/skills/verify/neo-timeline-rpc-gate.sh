#!/usr/bin/env bash
set -euo pipefail

evidence=$1
verify=.claude/skills/verify
patch=$verify/neo-timeline-rpc-baseline.patch
[[ "$evidence" = /* ]] || { echo 'Evidence directory must be absolute'; exit 2; }
if [[ "${GITHUB_ACTIONS:-}" = true ]]; then
  [[ "$(uname -s)" = Linux && "$(nproc)" -eq 4 ]] || { echo 'Expected a 4-vCPU Linux runner'; exit 2; }
fi
pinned=${BUN_VERSION:-1.5.0}
[[ "$(bun --version)" = "$pinned" ]] || { echo "Expected Bun $pinned, found $(bun --version)"; exit 2; }
mkdir -p "$evidence"
git rev-parse HEAD > "$evidence/candidate-commit.txt"
cp "$patch" "$evidence/"
git apply --check "$patch"

run_variant() {
  local variant=$1 size proof_exit failed=0 proof="$verify/neo-timeline-rpc.ts"
  for size in 10000 100000; do
    proof_exit=0
    bash "$verify/proof-run.sh" "$evidence/$variant-$size" "$proof" "$size" "$variant" || proof_exit=$?
    cat "$evidence/$variant-$size/proof.log" "$evidence/$variant-$size/run-status.json"
    if [[ "$proof_exit" -ne 0 ]]; then failed=1; fi
  done
  return "$failed"
}

failed=0
run_variant after || failed=1
git apply "$patch"
trap 'git apply -R "$patch"' EXIT
run_variant before || failed=1
git apply -R "$patch"
trap - EXIT
if [[ "$failed" -ne 0 ]]; then exit "$failed"; fi
bun "$verify/neo-timeline-rpc-compare.ts" "$evidence" | tee "$evidence/comparison.txt"
