# Stranded deliveries recover through the database worker

Run from the worktree root. No model, GUI, GitHub or real data is used.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/delivery-reconcile-reader.ts
```

The helper starts an isolated file-backed daemon, opens the Neo session over RPC and
seeds one `enqueued` and one `submitted` user message with no delivery job. It
then waits for the real 60 s reconcile timer.

The user-visible end state: the submitted message is `failed` and the enqueued
one has a pending delivery job. `evidence/reconcile.json` must also show zero
main-connection delivery reads while the timer ran; before the change both
counters are non-zero and the journey fails.
