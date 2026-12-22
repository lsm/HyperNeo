# A goal round reads its brief from goal events

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-rounds.ts
```

The helper starts a real daemon with a fresh HOME/data/DB, a loopback ephemeral
port and the refusing GitHub stub, and calls operations over the owner-only
local socket. No provider or model is used.

Root Neo creates a goal and edits its summary through `goal.session.update`.
The job processor is stopped, so the helper seeds `goal_rounds` and `goal_steps`
rows straight into the run's DB, with each round's cursor at the goal's last
event. Then, over RPC:

- `goal.step.report` settles one of round 1's steps, and a second edit follows.
- `goal.round.brief` for round 2 holds the aim, the summary, round 1's note
  with its settled step's handoff and its open step, and under "Changed since
  round 1 began" the numbered settle and second edit but not the first edit. Its
  `revision` is the goal's. An unknown round is `not_found`.
- `goal.step.brief` for the open step lists the numbered settle and second edit,
  but not the edit made before the step was planned.

- For a reading citing the settlement and the edit, request `goal.state.get`
  with `includeSources: true`. Only the original pricing report and its timestamp
  appear in the reading's sources. The default request omits sources.

Inspect `goal-rounds.json` for each reply and the run's `goal_events` rows.
