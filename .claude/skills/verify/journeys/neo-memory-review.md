Run the nightly memory review on an isolated daemon with a fresh database and an ephemeral
loopback port.

```bash
bash .claude/skills/verify/proof-run.sh <absolute-evidence-directory> .claude/skills/verify/neo-memory-review.ts
```

The proof seeds human messages, finished todos and an answered card for a manual Neo session.
It moves the daemon clock through five scheduler checks to verify the 03:00 Eastern window, the
persisted review turn, and the completed cutoff before and after the root Neo MCP call. The
following night fires on todos alone. An incomplete review retries with the same inputs the next
night. The helper closes the daemon and saves the observed outcomes in `nightly-review.json`.
