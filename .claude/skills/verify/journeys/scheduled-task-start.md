# A scheduled task's place passes the start check

When a scheduled task comes due it opens a todo, and the worker for that todo
starts in the shared home. It must not be handed the Neo session's own folder,
because the start check refuses that with `invalid_place`.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  "$PWD/.claude/skills/verify/scheduled-task-start.ts"
```

The helper fires a real saved schedule in an isolated daemon, then passes the
saved target to the real `work.start`. No model is configured, so the start
stops at `identity_required`, the check after the place. A worker session is not
created.
