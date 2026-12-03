# Usage page and `hyperneo usage` match usage.query

Build the web UI with `bun run --cwd packages/web build`, then run:

```bash
NODE_PATH=<directory-containing-playwright> \
  bash .claude/skills/verify/usage-page.sh /absolute/fresh/run-dir 9393
```

Use a fresh absolute run directory and a free port other than 8399. No model,
credentials or real stores are used. `usage-page-seed.ts` writes synthetic
Claude transcripts and Codex rollouts dated three hours ago under the run's
HOME, one Codex call without cache fields. The helper starts the daemon from
`env -i` with NODE_ENV=test and `HYPERNEO_TEST_USAGE_INGEST=1`, waits until
`usage.query` sees all six calls, seeds `sessions` and `work_started_sessions`
rows with sqlite3, and pairs a headless browser through `/pair`.

For each split (source, model, attribution) it checks that `hyperneo usage --to
<t> --by <split>` over the session door returns exactly what `usage.query`
returns, that Settings > Usage shows the same groups and per-group call counts,
that the totals' cache hit matches the query rows, and that the call without
cache shows "not reported". It then switches the page to hourly buckets.

Pass: the helper prints `PASS: page, CLI and usage.query agree ...` and exits 0.
Evidence: `evidence/usage-page.json` and one PNG per split plus the hourly view.
