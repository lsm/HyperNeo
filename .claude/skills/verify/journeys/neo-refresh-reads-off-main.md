# Neo driver refresh and snapshot reads stay off the event loop

The one-minute `neo.work.driver.refresh` job reads pending worker answers and
the cards it may apply. `neo.snapshot` reads each project's workspace aliases
and the conversation's scheduled wake history. All of these must run on the DB
read worker, one worker call per caller.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/neo-refresh-reads-off-main.ts
```

The proof seeds a project with a workspace alias and a child project without
one, runs the real refresh job, then calls `neo.snapshot` over the
authenticated WebSocket. It injects a 1.2-second blocking wait the first time
the answer, archive-card, alias or wake SQL reaches the main connection.
Pass: the snapshot lists the project's aliases and the child inherits them, wakes are listed, zero
main-connection reads of each shape, timer lag under one second for both steps,
and `neo refresh reads off main: PASS` in `proof.log`. The base blocked
each step for over two seconds with six main reads.
