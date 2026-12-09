# Todo wait refresh and pack checks read todos off the event loop

The one-minute `neo.work.driver.refresh` job re-reads each open todo before it
ends a wait and after each pack completion check. Both reads must run on the DB
read worker; the writes that follow re-check the row in their own transaction.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/neo-wait-refresh-off-main.ts
```

The proof seeds an open matter with five open todos and one todo whose time
wait has passed, then runs the real refresh job. It injects a 1.2-second
blocking wait the first time the open-todo lookup reaches the main connection.
Pass: the waiting todo is back to `todo` with its wait cleared, zero
main-connection lookups, timer lag under one second, and
`neo wait refresh off main: PASS` in `proof.log`. The base made 18 main lookups
and blocked the refresh for over a second.
