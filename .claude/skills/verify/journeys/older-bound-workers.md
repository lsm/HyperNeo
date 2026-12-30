# Release older bound workers

Run the isolated daemon with synthetic sessions.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-release-unbound-worker.ts verify
```

The driver refresh encounters workers still bound to todos completed or removed
30 days ago. Neither has a pending release fact. A third worker has a live
follow-up binding. In `todo-release-unbound.json`, check that the first two
sessions are archived with both release and archive stamps. The reused session
must stay active with neither stamp. The same run checks unbound workers.
