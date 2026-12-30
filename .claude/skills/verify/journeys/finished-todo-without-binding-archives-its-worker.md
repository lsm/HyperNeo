# A finished todo with no session binding still archives its worker

Run the isolated daemon with synthetic sessions:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-release-unbound-worker.ts verify
```

Alongside the [bound workers](older-bound-workers.md), the helper seeds three workers Neo started for done todos finished 30 days ago.
None of these three todos has a `neo_todo_sessions` row. The second worker was left by a refused
start, so it is recorded as released. A live follow-up todo is bound to the third. It then moves the driver refresh job to now and waits for it.

End state in `todo-release-unbound.json`: the first two workers are
`archived` with `core/released` facts, and the worker the live todo is bound to stays `active`.
No model, provider or real data is used.
