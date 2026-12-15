# Retry a coding assignment and check reviewer independence

Run with a fresh evidence directory on an isolated host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-eligibility.ts
```

Both WebSocket batches must return the same bot on retry, refuse Verify without
an available candidate and reject a review handoff to the author. Verify reaches
the pull request stub twice per batch. The handoff must be rejected before that
lookup. Require zero direct assignment reads across the two batches.
