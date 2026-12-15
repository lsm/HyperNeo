# Assign a reviewer with a large coding history

Run in a fresh evidence directory on an isolated test host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-eligibility.ts
```

The isolated daemon has 100,000 synthetic historical facts and a local GitHub stub.
Assign the configured review bot twice through the WebSocket operation. Both calls
must return the same assignment. A changed contract, stale head and missing todo
must be refused before the external lookup.
Repeat the batch including the [existing assignment checks](coding-existing-assignments.md).
Expect eight stub calls in total, no direct eligibility queries on the main connection
and a duration for each batch.
