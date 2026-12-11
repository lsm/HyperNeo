# One stored worker status, read by owner and queue facts

Follow SKILL.md's resource guard with existing dependencies and a fresh
absolute evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-worker-status-wire.ts
```

The proof boots a real daemon on a fresh synthetic DB, binds a doing step to a
synthetic worker and wraps `work.status` to script its replies. Each round runs
the real driver refresh job. It expects: after the worker replies and goes idle,
the stored status is `done` and both the queue and the step owner see it idle;
when the worker runs again, both see it running; when it goes idle again, idle
again; a failed read keeps `done` but counts as unknown. On a tree without the
wiring, the queue and owner still read the nudge copy and the first round fails.
Evidence is `neo-worker-status-wire.json`.
