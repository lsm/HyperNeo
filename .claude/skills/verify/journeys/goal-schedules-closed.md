# Old goal schedules close on upgrade without losing rows

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-schedules-closed.ts
```

The helper starts real daemons on one fresh synthetic DB, with a loopback
ephemeral port and the refusing GitHub stub. No provider or model is called.

- First start: root Neo creates a goal and a reminder. The helper adds an active
  `goal` and an active `goal_review` schedule for the goal, as an older build
  wrote them. It makes both of their fire jobs due now and clears the
  `migration_551` marker.
- Upgraded start: both goal schedules are `done` (paused ones close too) and
  the reminder stays active.
  All three rows and both jobs are still stored. Both due jobs complete as
  `superseded`, not failed with an unregistered source. `schedule.session.list`
  still reads every row.
- `goal.session.create` with a `cadence` or a structured `metric` is refused as
  an unknown key, `goal.journal.append` with a `metricPoint` likewise, and
  `goal.facts` is an unknown operation.

Inspect `goal-schedules-closed.json` for the rows before and after, the jobs and
the refusals.
