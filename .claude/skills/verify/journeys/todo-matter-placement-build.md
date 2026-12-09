# Build the todo matter placement decision

Run this journey with the pinned Bun and the guarded wrapper in SKILL.md.
Use a fresh absolute directory for each run.

```sh
bash .claude/skills/verify/proof-run.sh "$AFTER_EVIDENCE" .claude/skills/verify/todo-placement-build.ts verify
```

The helper starts an isolated daemon with an ephemeral loopback port and synthetic
Track matter. It invokes the planner directly and looks up the planned origin
through the repository's reader. Require a join while the step is live, an open
plan after the step ages, a join to a matter explicitly seeded at that origin,
and a refusal after it settles. Also address the settled matter directly by
ID after its unfinished step is removed. Require an `ask_settled` refusal.
The public `neo.matter.read` operation must show the source and settled
follower cards unchanged after planning.

The build leaves public add and propose callers unchanged. Repeat this journey
through those callers in the activation slice. There is no browser or provider
turn. Retain the JSON results and wrapper exit code. Before construction the
helper's `before` mode records the missing planner.
