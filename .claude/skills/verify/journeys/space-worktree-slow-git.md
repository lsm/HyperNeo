# A slow git command does not freeze the daemon while a Space task's worktree changes

Starting a Space task adds a worktree for it, and archiving the task removes it.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/space-worktree-slow-git.ts
```

The helper boots an isolated test daemon with a synthetic repository and a
synthetic model that needs no key. A stand-in `git` first on `PATH` passes every
command to the real one, but takes 1.35 s longer for one `worktree add` and one
`worktree remove`. The helper starts, cancels and archives a task over the real
WebSocket while it keeps asking `system.health`. End state: the worktree and its
branch exist after the start and are gone after the archive, and the event loop
never stops for 250 ms. Exit status is non-zero on any miss.
