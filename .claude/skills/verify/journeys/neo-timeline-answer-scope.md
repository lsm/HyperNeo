# Upgrade Neo answer scope

Run on the Linux CI runner with Bun 1.4.4 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-timeline-answer-scope.ts
```

The fixture interrupts the upgrade after one committed batch. The isolated
daemon starts on the partially upgraded synthetic database and finishes the
remaining answer scopes. Compare the staged timeline page with the snapshot
and both scope seeks after moving a parent, reparenting a child, and answering
a new card. The evidence records the resumed startup duration, backfill counts,
and the query plan. Pass requires exit 0, 500 scopes before restart, and
100,000 after restart.
