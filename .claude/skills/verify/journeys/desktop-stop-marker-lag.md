# Desktop stop marker on slow storage

Run on a Unix host using the repository's pinned Bun.

```bash
TMPDIR=/absolute/short/scratch VERIFY_PROOF_PREFIX=ds \
  bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/desktop-stop-marker-lag.ts
```

Use a short scratch path so the synthetic Desktop host socket fits the OS
path limit. The proof sends two concurrent `desktop.stop` requests for the
same synthetic worker through `operation.invoke`. The stand-in Desktop host
records which writes have synced when it receives each notification.

Both calls must return `stopped`. Each notification must follow the parent
directory syncs, the marker file sync and the worker directory sync. The
marker must be private. With 1.2 seconds of added latency on the marker sync,
the daemon's largest heartbeat gap must stay below 500 ms. The evidence file
records sync counts, timing and notification order.
