# Check the design merge in a plan brief

Run the isolated daemon with a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-plan-build.ts daemon-check
```

Read the delivered brief in the evidence. It must show the implementation
scope, the plan ID with its design PR merge check, and both prerequisite
edges. The displayed order puts verification before the build. Following
the IDs puts verification after the build and both after the design.

The verification step has an issue check that passes while its PR is still
open. Its own check must still appear in the brief for independent review.
Expect one checker start, both step IDs, and an accepted CLI verdict with
exit code 0. The proof uses a synthetic verdict.
