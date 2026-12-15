# Verify without a local project folder

Use a fresh evidence directory on an isolated host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-eligibility.ts
```

The fixture has 1,000 projects and 100,000 historical facts. The matching
repository has no folder. Both WebSocket batches must refuse Verify with a
missing project folder reason when given a candidate. Require eight pull
request views and zero project or workspace reads on the main connection.
