# Pull request CI time

Use the real GitHub Actions CI workflow. No daemon or browser is needed.
Choose five consecutive completed, non-cancelled full PR runs from
`gh run list -w CI -e pull_request --limit 30`. Skip runs without daemon tests.
For a workflow change also measure two consecutive full runs on the PR itself.

Run this in Bash with the run IDs as arguments. Times are seconds from run
creation to completion, then per daemon bucket from creation to start, from
job creation to start (runner wait), and from start to finish. Compare the
path filter with the buckets to distinguish an initial queue from staggered
starts. Check the Actions matrix for complete coverage and green checks.

```bash
measure_ci() {
  local id run jobs
  for id in "$@"; do
    run=$(gh api "repos/{owner}/{repo}/actions/runs/$id") || return 1
    jobs=$(gh api "repos/{owner}/{repo}/actions/runs/$id/jobs?per_page=100") || return 1
    jq -er --argjson run "$run" '
      ($run.created_at | fromdateiso8601) as $start |
      [.jobs[] | select(.name | startswith("Daemon Unit Tests (daemon-"))] as $units |
      if $run.event != "pull_request" or $run.name != "CI" or
         ($run.conclusion != "success" and $run.conclusion != "failure") or
         ($units | length) == 0 or any($units[]; .conclusion == "skipped")
      then error("expected a completed full PR CI run") else
        [$run.id, $run.conclusion, (($run.updated_at | fromdateiso8601) - $start)],
        ((.jobs[] | select(.name == "Path Filter")), $units[]) |
        if type == "array" then @tsv else
          (.started_at | fromdateiso8601) as $s |
          [.name, ($s - $start), ($s - (.created_at | fromdateiso8601)),
           ((.completed_at | fromdateiso8601) - $s)] | @tsv
        end
      end' <<< "$jobs" || return 1
  done
}
measure_ci "$@"
```

The target is five runs at most 720 seconds each and a slowest daemon
bucket below 480 seconds. Record misses even if the checks passed.
