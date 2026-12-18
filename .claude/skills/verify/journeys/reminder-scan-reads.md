# Reminder scan

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/reminder-scan-reads.ts` with a fresh scratch evidence directory.
The scan runs against 20,000 synthetic reminders that are not yet due. Require zero `mainReads` of the due-reminder query and compare `elapsedMs`.
