# PR merge approval scope and discard

Use the pinned Bun and the isolation described in [Verify](../SKILL.md). Build
the current web tree with `cd packages/web && bun run build`. From the worktree
root, run this with a fresh absolute evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/question-retire-when.ts --merge-card --web
```

The helper starts an isolated daemon on a free port, seeds a protected legacy
card on a foreign matter, and records an exact-head tracking receipt on the
owning matter. Neo's normal retirement and attempted discard both refuse. A
paired browser opens the legacy card, cancels the discard once, then confirms
it. The open card disappears. The public question reader shows the human
discard reason and no answer. Exactly one reissue notice is queued. The
production merge decision still returns `needs_human_signoff` for the synthetic
`human-merge` label and saved policy.

Two new requests pass a foreign ask with either an absent or foreign todo.
Both receipts point to the tracked matter and todo. Requests with a missing,
wrong or stale head, or with competing matters at the same head, refuse.
A new request with no ask or todo reissues the approval on the owning matter.

Keep `receipts.json`, `discard-dialog.png`, `proof.log` and `run-status.json`.
Omit `--web` for the same discard through authenticated human RPC with no
browser. The wrapper stops the daemon and removes its synthetic data. GitHub
and provider calls are isolated. The browser exercise covers desktop web.
