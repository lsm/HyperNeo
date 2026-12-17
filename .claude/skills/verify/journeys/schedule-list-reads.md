# List reminders without per-row lookups

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/lane-b-session-schedule-create.ts progress` with a fresh output directory.

The isolated daemon lists one target through RPC among 20,000 schedules.
Require all 500 reminder notes in creation order, no unrelated rows, zero
directLists and directFacts, a reported listMs and exit 0.
