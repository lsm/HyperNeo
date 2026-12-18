# Verify the staged Neo timeline payload

On the Linux CI runner with Bun 1.4.4, use a fresh evidence directory for each
fixture:

```sh
for journey in neo-timeline-page-keys neo-timeline-projections neo-timeline-media; do
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE/$journey" ".claude/skills/verify/$journey.ts" || exit "$?"
done
```

The isolated daemon reads synthetic history through the staged reader. Compare
the ordered answer previews with the snapshot, including the stored todo title
and the empty fallback for a missing todo. Compare ask delivery with the legacy
reader and verify quote and media parity. Check one history statement per page,
two indexed answer-scope seeks, and the retry lookup. Media preview reads are
counted separately. Each proof must exit 0.
