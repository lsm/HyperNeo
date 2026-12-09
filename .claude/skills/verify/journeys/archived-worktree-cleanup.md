# Archive protects worktrees with work or live references

Use the metadata-only proof setup in [SKILL.md](../SKILL.md).

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/archived-worktree-cleanup.ts
```

The helper launches an isolated daemon and uses the real owner WebSocket
`session.archive` and `work.cleanup.sweep` RPCs. It creates fifteen synthetic
worktrees with a local bare origin and seeds merged, closed and open PRs.
Archive and sweep retain every legacy checkout, including clean published work,
squash-merged work, Finder metadata and known build-info files. They also keep
local-only commits, uncommitted and ignored files, open references and reopened
workers. Archiving a dirty worktree reports that it has uncommitted changes.
The proof checks preserved branch IDs, remote-tracking refs and existing
keep markers. An absent checkout clears its stale session worktree entry.

A loopback Git remote stalls deliberately. Archive returns within the verification
deadline and preserves the checkout. A synthetic GitHub reply covers identical
and different landed bytes. Both checkouts remain intact.
