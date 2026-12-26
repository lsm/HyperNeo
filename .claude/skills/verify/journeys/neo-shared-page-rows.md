# Chat page and publication page read the same way

The two ledgers share their page query. Run both proofs from the worktree root
with Bun 1.5.0 and fresh evidence directories. Each starts an isolated daemon.

```sh
bash .claude/skills/verify/proof-run.sh "$ASKS" .claude/skills/verify/ask-page-cost.ts
bash .claude/skills/verify/proof-run.sh "$PUBLICATIONS" .claude/skills/verify/lane-a-publication-page-db.ts verify
```

Pass requires exit 0 from both: the chat page returns all 50 messages and the
publication forward, newest, earlier and empty pages keep their cursors.
