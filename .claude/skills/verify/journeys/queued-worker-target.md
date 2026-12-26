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
