# Nightly review model and report builders

Run with the shared isolation and pinned Bun in `../SKILL.md`.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-nightly-review-builders.ts
```

The helper uses synthetic provider facts for all three selection tiers and generates empty-day
reports across both Eastern daylight-saving changes. It feeds the drafts into the daemon's
publication writer, checks that retries reuse the original receipt and rejects a changed draft for
the same date. The public WebSocket reader returns the short report, model and reason once per date.
Check the wrapper exit status, report Markdown files and `nightly-review-builders.json`.
This journey exercises the builders and the publication writer. The schedule, model turn,
and scoped completion operation require their own integration proof.
