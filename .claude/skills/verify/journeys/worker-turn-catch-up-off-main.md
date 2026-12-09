# Worker-turn catch-up stays off the event loop

The five-minute `neo.pack.sweep` job finds workers of open or recently finished
todos and records their new turns. Both reads must run on the DB read worker,
and the candidate query must stay linear in delivery history.

```bash
bun .claude/skills/verify/catch-up-plan.ts            # optional: <openTodos> <inputsPerTodo>
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/catch-up-responsiveness.ts
```

`catch-up-plan.ts` builds an in-memory synthetic history (200 open todos, 2,000
finished, 88,000 delivery inputs) and fails if the candidate query takes over
500 ms. The pre-fix `OR` join scanned every delivery input per todo and took
several seconds.

`catch-up-responsiveness.ts` seeds one doing todo whose send reached a
synthetic HyperNeo worker with one finished turn, then runs the real sweep job.
It injects a 1.2-second blocking wait if the candidate or cursor SQL reaches the
main connection. Pass: the turn is recorded, zero main-connection reads, timer
lag under one second, and `catch-up responsiveness: PASS` in `proof.log`.
