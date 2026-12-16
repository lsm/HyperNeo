# Check open questions before a worker notification

Run the [pending notes journey](worker-held-notes.md). Count direct todo,
matter, question, session, pack and delivery reads through the next checkable
list request, including reads after the receipt. The first read incurs a
modeled 350 ms delay. Require zero replyReads, a saved receipt, unchanged
plan and job IDs, a rejected stale draft and exit 0.
