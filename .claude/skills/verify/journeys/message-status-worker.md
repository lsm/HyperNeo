# Check message status across queue and transcript history

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/message-status-worker.ts` with a fresh scratch output directory.

With 20,000 synthetic messages, check direct and batched delivery, an unbatched queued note, separate mailbox and delivery failure reasons, and a missing receipt. Inspect `sixReceiptsMs` and require zero `mainReads`.
