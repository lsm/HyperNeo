## Source-labelled schedule list (G7 contract)

On a fresh isolated daemon from Launch, run
`bun .claude/skills/verify/session-schedule-labels.ts <port> "$RUN"`.
It opens a synthetic Neo, creates a reminder on Neo and another on a second
target, then reads the real `schedule.session.list` RPC using the shared result
type. Each reminder is labelled with its note. Each target sees only its
schedules, including cadence, next run, last outcome/skip reason and
`nudgeEvery - dueCount`. A repeated read returns the same rows, and pause and
resume must survive a fresh list read.

Evidence: `evidence/schedule-labels.json`. This proves the shared read contract
and local-user RPC controls, not the web schedules strip (the next G7 slice),
actual wake delivery, or an iOS screen. No provider/model, GUI, real DB or GitHub
requests are used. Stop the isolated daemon and mock with `stop.sh`.
