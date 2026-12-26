# Retry a worker start after an identity lookup fails

Run with a fresh evidence directory and Bun 1.5.0.

```sh
VERIFY_PROOF_PREFIX=r bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/worker-reuse-recovery.ts
```

The isolated daemon's Neo MCP tool starts work for a todo with an assigned
idle worker. The synthetic driver rejects its first recorded-identity read.
Check that the initial error reaches Neo before delivery. The second start
must deliver to the assigned worker. An immediate third start must report
the worker busy during the successful handoff.

Require exit zero and check `worker-reuse-recovery.json` for two identity
reads, one delivery to the original worker, and zero replacement starts.
