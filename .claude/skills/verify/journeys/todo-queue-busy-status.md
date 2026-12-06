# A busy status read holds a queued todo over a stale saved row

The saved `work_sessions` row comes from a separate sync job and can be stale.
When it says something other than `running` or `queued`, the todo queue reads
`work.status` directly. A `busy` refusal holds the send. A `not_found` refusal
releases it, so the send fails fast as before.

Read SKILL.md's shared isolation setup. No provider, model, GUI or port 8399.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-queue-busy-status.ts
```

The helper wraps the real daemon's `work.status` so one HyperNeo worker refuses
`busy` and another refuses `not_found`, and saves a `done` row for each. The
first todo stays `todo`, unstarted, with a worker-wait reason until the wrapper
stops refusing; then the queue releases it and it starts. The second starts at
once. The synthetic workers have no provider identity, so each released send
then blocks on `identity_required`; that is outside this check. Without the fix
the first todo starts while status still refuses `busy`. Evidence is in
`observed.json`; the wrapper records the exit code.
