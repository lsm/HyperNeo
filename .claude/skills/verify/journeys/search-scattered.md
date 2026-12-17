# Search a small group across a large history

Run with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/search-read-cost.ts cold scattered
```

This spreads 50 local messages across 200,000 turns. Compare first and repeat
times and result hashes before and after the change. Require matching hashes,
20 exact results per group, searches below 250 ms and the concurrent status
read finishing first. Repeat the [work.find check](work-search-reader-responsiveness.md)
with zero delay and fanout enabled.
