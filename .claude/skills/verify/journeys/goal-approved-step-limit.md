# A step limit approved before the upgrade follows the goal

New goals have no step limit, but a human may already have approved one on a
mandate card whose goal was not created yet. Follow SKILL.md for runtime,
resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-approved-step-limit.ts
```

The helper approves and saves a mandate with `stepLimit: 1` through RPC,
restarts its isolated daemon and calls `goal.session.create` without a limit,
as the current prompt does. Expect one goal with that limit, and the same goal
on retry. It then approves limits that name no step limit and pins the goal to
them. The round brief must show the confirmed preview and `Steps remaining: 1
of 1`. No provider or model is called.
