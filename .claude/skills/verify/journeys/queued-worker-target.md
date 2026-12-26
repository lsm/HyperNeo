# Change the worker before a signed step starts

Run the isolated breakdown journey with Bun 1.5.0 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/plan-breakdown-storage.ts
```

The fixture holds the design and records a button signature over two steps.
Through WebSocket operations, changing the second instruction must return
`plan_step_signed`. Editing only the start target must succeed. Require exit
zero and check `queuedEdit` in `observed.json`. Neo sees the new model and
effort, the original instruction and both prerequisites, with no worker started.

For a dispatch race, intercept the runner's worker choice in the isolated daemon.
Commit a replacement start through the todo mutation writer before returning the
old choice. Repeat with a reuse decision and with a pending automatic ranking.
Capture work.start and work.send instead of launching workers. Each run must
produce one start on the replacement adapter, no send to the old session, and
the same requested model in neo.todo.read as in work.start.
