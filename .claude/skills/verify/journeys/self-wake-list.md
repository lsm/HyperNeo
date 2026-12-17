# List worker wakes

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/lane-b-session-schedule-create.ts progress` with a fresh output directory.

The isolated daemon seeds 20,000 schedules. A registered worker invokes
`schedule.self.list` through the MCP handler. Expect only the Wake up label,
no reminders, zero directLists, a reported selfMs and exit 0.
