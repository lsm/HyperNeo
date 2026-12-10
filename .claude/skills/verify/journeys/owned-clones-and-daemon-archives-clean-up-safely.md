# Owned clones and daemon archives clean up safely

Use the shared metadata-only setup from SKILL.md with the owned-daemon helper:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/work-cleanup-owned-folders.ts
```

The helper builds a synthetic source checkout with a local bare origin. It runs
the coding pack's real execution preparation twice into the data dir's
`claude-worktrees` root, the root the Claude Desktop archive passes. One prepared
clone pushes its worker branch; the other keeps a commit on a local branch while
HEAD sits on the published target. Both go through `cleanupOwnedWorktree`.

It then boots an isolated daemon with its job processor running, places three
HyperNeo session worktrees through the daemon's own worktree manager, and seeds a
done todo for each. One worktree is clean, one has an uncommitted file, and one is
clean and locked with a running process inside. On Linux the process check is
limited to children of the proof process. The helper moves the pending driver
refresh job to now, waits for the archives, stops the process, and runs another
refresh.

End state in `work-cleanup-owned-folders.json`: both legacy clones remain, and
the unpublished commit is still on its local branch. All three daemon sessions
are archived and keep their worktrees and branches. The busy worker keeps its
worktree and lock while the process is live. After it exits, the refresh can
record the worker's release while retaining the checkout.

The Desktop adapter's archive path is covered separately by focused tests. The
helper uses synthetic Git and daemon data without a model or Desktop app.
