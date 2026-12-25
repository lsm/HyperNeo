# Work lookups leave the lag log readable

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/codex-worktree-folders.ts
```

The helper gives an isolated daemon a synthetic Codex database with 24,000 threads in 8,000 worktree
folders, most of them deleted, and sends eight `work.find` requests at once over the WebSocket. Each
thread must come back under its project when the worktree still exists, and under its own folder when
it does not. The recorder behind `event_loop.lag_activity` must drop nothing, must still hold the
entry written before the lookups, and the event loop must not block for 250 ms.
