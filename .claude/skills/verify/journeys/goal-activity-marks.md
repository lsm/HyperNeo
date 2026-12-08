# Goal writes reach the work activity stream

Use the isolated metadata proof wrapper from SKILL.md with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/goal-activity-marks.ts
```

The helper starts a fresh daemon without model turns and joins `work.activity`
over WebSocket. It creates goals and reports step status through RPC. It uses
the daemon's database gateway to exercise round, step receipt, handoff,
re-parenting, archive and deletion writes.

Pass when the opt-in reader advertises `goal` and both the reader and the
joined client see the same `goal.changed` marks for each applied write, including
deleted goals and goals whose sessions were detached. A stale step report and a
repeated parent assignment leave no mark. Read each reply in `observed.json`.
