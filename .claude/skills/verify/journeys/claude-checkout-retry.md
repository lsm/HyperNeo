# Retry archived Claude checkouts

Run with pinned Bun and a new evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/claude-checkout-retry.ts
```

The isolated daemon reads synthetic Desktop records with transcripts dated
before todo completion and a stubbed empty CLI session list. The owner calls
`work.cleanup.sweep` over RPC. In `sweep.json`,
check for three removals covering a saved checkout under a symlinked ancestor, a parent-folder start and
a legacy start whose removal receipt names another directory. The published
branch must survive. A blocked CLI peer protects its own checkout. The digest
also distinguishes a lock, a draft, a conflicting claim and two prior removals.

The draft is a symlink in a second legacy checkout with a receipt for another
directory. After the fixture moves the link outside the checkout, check that
the next sweep in `retry.json` removes only that checkout and the draft remains
readable at its saved location.
