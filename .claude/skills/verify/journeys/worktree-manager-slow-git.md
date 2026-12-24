# A slow git start does not freeze the daemon while it works with worktrees

Choosing a folder for a new session lists its branches, starting the session adds
a worktree, and archiving it checks for commits that exist nowhere else.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/worktree-manager-slow-git.ts
```

The helper boots an isolated test daemon with a synthetic repository and holds one
`git` start for 1.35 s in each step: `git.branches` and `session.archive` over the
real WebSocket, and worktree creation through that daemon's worktree manager. It
keeps asking `system.health` meanwhile. End state: the branch list is right, the
worktree exists, the archive asks for confirmation and names the unmerged commit,
and the event loop never stops for 250 ms. Exit status is non-zero on any miss.
