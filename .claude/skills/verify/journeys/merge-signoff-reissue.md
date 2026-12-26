# Reissue a withdrawn merge sign-off

Use fresh evidence directories with the pinned Bun and stubbed GitHub.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-daemon-merge-sweep.ts merge-signoff reissue
bash .claude/skills/verify/proof-run.sh "$STANDALONE" .claude/skills/verify/question-retire-when.ts --standalone-merge-card
```

A separate approval must point to the daemon Merge card while human-merge is
present, including on a later label page. Unreadable labels must block issuance.
After withdrawal, the open review question delays a replacement. Clearing it
produces one new card and leaves the old one retired. Press Merge once over RPC.
Missing review, unstable CI, unreadable labels and a changed final head must
each produce zero merges. Restoring readiness produces exactly one squash
pinned to the signed head across two sweeps. Both commands must exit zero.
