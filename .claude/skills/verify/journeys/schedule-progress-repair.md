# Refresh reminders awaiting job repair

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/lane-b-session-schedule-create.ts progress` with a fresh output directory.

The isolated daemon creates a reminder over RPC. Of 20,000 additional reminders,
1,000 have a positive due count but no pending job. After recipient and global
refreshes, those 1,000 must still be available for repair. The RPC reminder must
record progress and reset its count. Expect zero remaining progress candidates,
zero direct list reads during refresh, a reported progressMs and exit 0.
