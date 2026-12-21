# The session list stays current while a todo sweep is slow

The one-minute `neo.work.driver.refresh` job saves every app's session status
first, then sweeps the todos. When a sweep runs past a minute, the next run
still saves the statuses and leaves the todos to the sweep already working.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/session-sync-during-slow-sweep.ts
```

The proof starts an isolated daemon with its real job processors and holds the
first todo sweep open. It then renames a session behind the daemon's back,
makes the next run due and reads `work.activity.read` over RPC.

Pass: the new name is listed while the first sweep is still processing, the
overlapping run returns `{"refreshed":false}`, todos are swept once until the
hold is released and again after it, and the startup `work.sessions.sync` job
does not repeat. `run-status.json` has exit code 0.
