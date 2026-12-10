# Todo reads stay fast

Todo reads share one reader worker, so a slow one delays every request behind
it. The helper fills its own database with more rows than a busy install (5,000
requests, 20,000 todos), then times every read in `neo.todoReads` and
`neo.todoSessionReads`, and the desktop lookup. It needs no daemon and no network.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/todo-read-cost.ts
```

It fails when a read takes over 250 ms, and when a read was added without being
listed. Each line also prints a hash of the result: run it before and after a
query change to see whether the rows or their order changed. Evidence is
`todo-read-cost.json` and `proof.log`.
