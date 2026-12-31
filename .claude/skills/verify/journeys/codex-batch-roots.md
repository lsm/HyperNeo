# Concurrent Codex status reads

Run with an unused evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/codex-work-status.ts --batch
```

The public status request must report busy while the synthetic peer holds
resume. With 20,000 threads and 8,000 project roots, compare `elapsedMs`
for 80 concurrent daemon reads. Require one shared root list, all 80 results
in request order and exit code zero.

On macOS, use `codex-status-memory.ts` with the same isolated proof wrapper.
It seeds 24 long synthetic transcripts, drives concurrent public status calls
with input receipts, and records the physical footprint before, during and after the burst. Require
all 24 completed turns with their receipt evidence and at most 240 MiB of burst growth. This caps allocations
for this journey; measure the full daemon separately.
