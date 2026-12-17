# Create one wake from concurrent requests

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/lane-b-session-schedule-create.ts progress` with a fresh output directory.

The isolated daemon seeds 20,000 schedules and holds a writer while a worker
requests two different notes through MCP. After release, expect one success
with its requested note, one exists rejection, one new schedule and one
matching pending job. Require zero directFacts, a reported createMs and exit 0.
