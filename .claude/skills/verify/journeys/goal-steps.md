# A goal step takes sink reports in order and reads its brief

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-steps.ts
```

The helper starts a real daemon with a fresh HOME/data/DB, a loopback ephemeral
port and the refusing GitHub stub, and calls operations over the owner-only
local socket. No provider or model is used.

Root Neo creates a goal through `goal.session.create`. Until rounds can hand
steps to a sink, the helper seeds two `goal_steps` rows straight into the run's
DB. Then, over RPC:

- `goal.step.report` shows a working note, refuses a settle without a handoff
  (`handoff_required`), settles the step `failed`, ignores a report at an older
  revision (`applied: false`), reopens the step at a newer revision, and
  settles it again as `done` with the new handoff.
- `goal.step.brief` for the other step holds the goal's title, done-test and
  summary, the step and its done-when, and the settled step's handoff. An
  unknown step is `not_found`.

Inspect `goal-steps.json` for each reply.
