# A Claude Code background worker's reply reaches its todo

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/claude-code-worker-response.ts
```

The proof adds a todo with the `worker_response` check and a `claude-code` start
target. A fake `claude` answers `--bg` by writing the transcript of a finished
turn and lists the session as idle. The daemon must accept that reply, shown by
its next step: asking the same worker what remains. Without an accepted reply
the todo stays `doing` and no question is asked. The fake cannot receive the
question, so the proof stops there. Evidence is
`claude-code-worker-response.json`.
