# A goal step with no place starts where the ask's coding work started

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-sink-place.ts
```

The helper starts a real daemon with a fresh HOME/data/DB, a loopback ephemeral
port and the refusing GitHub stub, and keeps its job processor running. No
provider or model is set up, so started workers fail with `unsupported_model`.

Root Neo creates a goal through `goal.session.create` with a planner and a
`neo.todo` sink whose start target has no place, as migrated and
prompt-created goals have. The helper links an open ask to the goal and seeds
`goal_steps` rows in the run's DB.

- An earlier step goes in through a sink whose target carries a place with a
  synthetic `github.com/example/widgets` remote, so the ask now has coding work
  in that repository.
- The helper queues `goal-step-submit` for a second step. The daemon's own job
  hands it to the goal's stored sink. The step gets a todo (`sinkRef`), and that
  todo's stored start target carries the earlier todo's place.
  `neo.todo.read` over RPC shows the todo.
- Before the fix, the same run settles the step `failed` with
  `place_required: coding work for github.com/example/widgets starts in its
  repository`.

Inspect `goal-sink-place.json` for the earlier target, the step row and the
new todo's stored target.
