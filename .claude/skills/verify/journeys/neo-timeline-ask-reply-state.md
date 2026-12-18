# Upgrade Neo reply state on human messages

Run on the Linux CI runner with Bun 1.5.0 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-timeline-ask-reply-state.ts
```

The synthetic upgrade interrupts the publication backfill after 500 committed
rows. Restart the daemon and verify that all 100,000 human messages carry the
matching publication. Append a late ask and competing replies through the
repositories. Check edits, deletion and rollback through the actual SQLite
transactions and compare the stored status with the existing delivery reader.
Pass requires exit 0 and matching results after each write.
