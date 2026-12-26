# Provider backoff retry keeps prompt order

Uses the [query failure governor](query-failure-governor.md) helper: a scripted
SDK on an ephemeral real daemon, with synthetic data only.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/query-failure-governor.ts consumed-order
```

The first query reads the prompt and fails with a 503. A second prompt is sent
during the backoff wait. Pass requires the retry query to read the first prompt
and then the second.
