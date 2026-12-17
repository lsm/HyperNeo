# Read schedule run history

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/lane-b-session-schedule-create.ts progress` with a fresh output directory.

The isolated daemon seeds 20,000 runs for an RPC-created reminder. Requesting
two runs must return the newest two in descending order. Expect an empty list
for a schedule that never fired and a not_found reply for a missing schedule.
Require zero directRuns, a reported runsMs and exit 0.
