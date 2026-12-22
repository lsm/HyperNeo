# A finished todo with no session binding still archives its worker

Run the isolated daemon with synthetic sessions:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-release-unbound-worker.ts verify
```

The helper seeds two workers Neo started for done todos finished 30 days ago.
Neither todo has a `neo_todo_sessions` row. A live follow-up todo is bound to the
second worker. It then moves the driver refresh job to now and waits for it.

End state in `todo-release-unbound.json`: the first worker is `archived` with a
`core/released` fact, and the worker the live todo is bound to stays `active`.
No model, provider or real data is used.
