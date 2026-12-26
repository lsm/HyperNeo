# Prompt survives a provider backoff retry

Uses the [query failure governor](query-failure-governor.md) helper: a scripted
SDK on an ephemeral real daemon, with synthetic data only.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/query-failure-governor.ts consumed-provider
```

Each query reads the prompt, leaves one more read open, as the real SDK does, and
fails with a 503. Pass requires four queries with the same prompt (the first and
three backoff retries) and the session ending in the provider cooldown. A retry
that does not restart the input queue stops at two queries and stays processing,
because the failed query's open read takes the re-enqueued prompt.
