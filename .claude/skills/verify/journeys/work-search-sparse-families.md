# Search local chats alongside a large adapter history

Run on an isolated host with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/search-read-cost.ts sparse
```

The first 50 of 200,000 synthetic turns are local messages and the last 50
are Claude turns. All others are Codex turns. Search for the common terms
across the three adapter groups concurrently. Require 20 exact results per
group, unchanged result hashes and a combined time under 250 ms. Repeat
without the sparse argument for an interleaved history.

Run the [work.find fan-out check](work-search-reader-responsiveness.md) with
zero delay to confirm both retained matches and no unreachable adapters.
