# Build the worker status writer

Follow SKILL.md's resource guard with existing dependencies and a fresh
absolute evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-worker-status-build.ts verify
```

Settle, follow and the report sweep now call this writer; `neo-worker-status-wire.md`
proves that wiring. This proof boots a real daemon on a
fresh synthetic DB, checks the migration added `live_since`, and calls
`neo.workerStatusWrites` through the real DB worker. It expects: a repeated
status keeps its time, a changed status moves it, a failed read keeps the status
and marks the check unknown, a read of another worker writes nothing, and no
`neo_todo_sessions` SQL runs on the main thread. Evidence is
`neo-worker-status-build.json`.
