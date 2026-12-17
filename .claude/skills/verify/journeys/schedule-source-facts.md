# Read reminder and self-wake notes

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/lane-b-session-schedule-create.ts progress` with a fresh output directory.

The isolated daemon creates a reminder through RPC and seeds 20,000 schedules.
Check that each source returns its own note and digest. Using the reminder ID
for a self-wake must return null. Refreshing the recipient must reset the due
count. Expect zero directFacts and directLists, a progressMs value and exit 0.
