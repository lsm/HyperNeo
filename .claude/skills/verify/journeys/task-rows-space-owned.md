# Task message rows belong to Space

`task_message_rows` and its triggers feed only the Space task page, so Space's schema
extension creates them. This proof starts real daemons on synthetic databases. No provider
is called. Run it with an absolute path that does not exist yet:

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/task-rows-space-owned.ts
```

`task-rows-space-owned.json` must show `pass: true`. The four cases run together, each with
its own database:

- Fresh, Space off: a session stores a message and is deleted, and the database has neither
  the table nor its triggers. Turning Space on adds them, and the task page shows a new
  task message.
- Fresh, Space on: every Space table exists, an ordinary message is not projected, and a
  task message is.
- v0.77.0 with Space data: with Space on, no table or row is lost and the task page shows
  the old messages. With Space off, every Space table keeps its exact rows after an
  ordinary message. A task message written while Space is off is still projected, because
  an existing database keeps its triggers. Back on, the page shows old and new messages.
- v0.77.0 that never had Space: it already has the table, and turning Space on works.

The compact feed shows only recent turns plus pinned files, so old text is looked for in
the full feed only.
