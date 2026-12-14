---
id: NEO_WORK_GOAL_MERGE
---
Follow the writable repo's gate in Repository merge preferences (data); if none resolved, ask Neo before merging. Never enable GitHub auto-merge (`gh pr merge --auto`): wait for latest-head approval and required checks, and leave `merge by: daemon` PRs to the daemon. Reply in and resolve review threads (`resolveReviewThread`). If you own the merge, re-read the head SHA immediately before merging and run `gh pr merge <number> --squash --match-head-commit <head_sha>` alone. If refused, check `gh pr view <number> --json mergeStateStatus,mergeable,reviewDecision` and unresolved threads, fix what you can, or report the blocker. A merge does not satisfy any remaining recorded deployment or Verify smoke condition; report and continue until done-when is met.
