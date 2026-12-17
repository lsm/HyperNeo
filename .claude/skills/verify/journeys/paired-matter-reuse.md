# Reuse a paired worker for the next step in a matter

Run with a fresh evidence directory.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/paired-session-archive.ts --same-matter
```

Two isolated daemons pair over RPC. The first todo finishes on the worker
host. Neo starts a second todo in the same matter with a folder and a model,
without naming a session. The host checks its own workers and the fixture
acknowledges the selected worker's summary command in place of a model.

Require exit zero. In `archive.json`, check that `ownerExit` is zero,
`compact.selectWorker` is true, `compact.reuse.result` is `compacted`, and
`compact.received` has one entry. The runner also checks the second todo
bound to the original paired worker and its inbox received the instruction once.

Repeat with a new evidence directory and append `--prepared` to the command.
This time Neo calls `work.start` through MCP with the same coding target and
a new head. Confirm the same results and `compact.prepared` equal to true.

Run once more with `--same-matter --prepared --close-during-compaction`.
The host pauses before confirming the summary while Neo closes the todo.
Require exit zero, `compact.reuse.result` equal to `compacted`, and an empty
`compact.received`. The start must return `todo_required` with no worker bound.
