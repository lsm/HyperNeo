# Archive protects worktrees with work or live references

Use the metadata-only proof setup in [SKILL.md](../SKILL.md).

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/archived-worktree-cleanup.ts
```

The helper launches an isolated daemon and uses the real owner WebSocket
`session.archive` and `work.cleanup.sweep` RPCs. It creates fourteen synthetic
worktrees with a local bare origin and seeds local ledger observations for
merged, closed and open PRs. Six published worktrees are reclaimed across
archive, retry after failed Git verification, merge and close. These include
a renamed remote and a squash merge whose original commit is still advertised
by the remote pull-request ref. The archive also clears a stale worktree entry
after the marked checkout has already been removed. A saved keep
marker, a local-only tagged commit, a second open session, an open card, an
open PR and two reopened workers each preserve a worktree. One reopened worker
owns a merged PR. A plain session archives without a cleanup receipt or a new
worktree root. The receipt records the RPC results and folder presence.

A loopback Git remote also stalls deliberately. The archive returns within the
verification deadline and keeps that checkout.
