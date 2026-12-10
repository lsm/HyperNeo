# Worker reads stay fast

Finding a free worker, cleaning up folders and catching up after a restart all
wait on the same reader worker as the todo reads. The helper fills the database
described in [todo-read-cost](todo-read-cost.md), then times every read in
`work.startedSessionReads`, `work.cleanup.reads` and `coding.turnPrReads`, and
the restart catch-up read.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/worker-read-cost.ts
```

It fails for the same reasons as the todo check. It also prints each answer's
size, so a read that matched nothing is visible, and the same result
hashes. Evidence is `worker-read-cost.json` and `proof.log`.
