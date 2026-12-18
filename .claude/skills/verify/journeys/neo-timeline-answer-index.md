# Neo timeline answer index

Use Bun 1.5.0 on the standard 4-vCPU Linux CI runner. Create an evidence
directory outside the checkout, then run from the worktree root.

```sh
for size in 10000 100000; do
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE/$size" \
    .claude/skills/verify/neo-timeline-answer-index.ts "$size" || exit "$?"
done
```

The isolated daemon reads one page using the production history reader. Each
fixture puts newer foreign answers ahead of eligible answers. One fixture has
fewer than 30 eligible answers. Verify the returned order and membership against
the snapshot and require identical results before and after the real migration
on the same rows. Measure the snapshot answer query before and after the migration
and verify its plan uses the chronology index. Open a fresh snapshot connection
for each phase and check that it sees the expected index columns. The staged
reader uses two answer-scope seeks and reads stored reply state. The evidence
includes the plans for both readers, index build time, and the writer lock window.

Measure the page through preview hydration and JSON encoding, and measure the
history SQL separately. Each direction uses 200 samples after 20 warm-ups,
with and without a synthetic writer on a separate thread. The 100,000-row
fixture must observe writes commit during measured snapshot reads. Require one history SQL
execution per page, count preview reads separately, and require a page p95 of
50 ms or less after the migration. The complete timeline RPC runs the same
gate once it is registered. For the sparse 100,000-row fixture, pool the three
sets of snapshot samples within each writer mode and require after-migration
snapshot answer p95 to be at or below its before-migration value.
