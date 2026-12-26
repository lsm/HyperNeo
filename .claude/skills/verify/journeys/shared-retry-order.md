# Shared failure retry keeps prompt order

Uses the [query failure governor](query-failure-governor.md) helper: a scripted
SDK on an ephemeral real daemon, with synthetic data only.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/query-failure-governor.ts consumed-order-shared
```

Two queries in a row read the prompt, start, and fail. A second prompt is sent
while the next retry waits. Pass requires that retry query to read the first
prompt and then the second.
