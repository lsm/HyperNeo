# Archive protects worktrees with work or live references

Use the metadata-only proof setup in [SKILL.md](../SKILL.md).

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/archived-worktree-cleanup.ts
```

The helper launches an isolated daemon and uses the real owner WebSocket
`session.archive` and `work.cleanup.sweep` RPCs. It creates nine synthetic
worktrees with a local bare origin and seeds local ledger observations for
merged, closed and open PRs. Four published worktrees are reclaimed across
archive, retry after failed Git verification, merge and close. A saved keep
marker, a local-only tagged commit, a second open session, an open card and an open PR each
preserve a worktree. The receipt records the RPC results and folder presence.
