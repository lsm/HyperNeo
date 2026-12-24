# Read reminder notes

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/lane-b-session-schedule-create.ts progress` with a fresh output directory.

The isolated daemon creates a reminder through RPC and seeds 20,000 schedules.
Check that the reminder source returns its own note. Expect zero directFacts and directLists, a progressMs value and exit 0.
