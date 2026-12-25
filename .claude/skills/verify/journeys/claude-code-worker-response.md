# A Claude Code background worker's reply closes its todo

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/claude-code-worker-response.ts
```

The proof adds a todo with the `worker_response` check and a `claude-code` start
target. A fake `claude` answers `--bg` by writing the transcript of a finished
turn and lists the session as idle. The daemon must mark the todo `done` with
that reply as its report. Evidence is `claude-code-worker-response.json`.
