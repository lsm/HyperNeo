# Neo's helper, row by row

Use the isolation and pinned Bun in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-helper-acceptance.ts
```

The script drives the acceptance table in
[the helper design](../../../../docs/design/neo-helper.md) on one database.
Synthetic workers report to Neo through their own operations servers, so the
daemon stores each chore and starts each helper by itself. Helpers and Neo call
operations through their own servers too. The daemon then dies with `SIGKILL`
and a second one opens the same database.

Check the wrapper exit code, `neo-helper-live.json` for the rows before the
crash and `neo-helper-crash.json` for the rows after it. Each entry is one row
of the table with what was seen. The row "the helper tries to run a command" is
[its own journey](neo-helper-tools.md).

No model runs and the job processor is stopped. Neo's and the helpers' turn
states, the chores' ages, the woken worker picking up its message and the end of
the 15-minute limit are synthetic: the script ages stored rows and calls the
daemon's own limit timer early. The 5-minute mark fires from the daemon's real
timer.
