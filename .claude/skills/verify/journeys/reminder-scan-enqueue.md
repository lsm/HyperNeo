# Reminder scan enqueue

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/reminder-scan-enqueue.ts` with a fresh scratch evidence directory.
The proof seeds 200,000 completed jobs across 50 queues, then ensures the reminder scan job 20 times. Require zero `mainStatements` against `job_queue`, exactly one pending scan, and compare `elapsedMs`.
