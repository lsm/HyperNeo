# The Claude and Codex checks run after the todo work

The one-minute `neo.work.driver.refresh` job starts four small checks once its
todo step ends: the Claude starter keep-alive, the idle background Claude
session stop, the leaked Computer Use process check, and the re-arm of the
Claude registration folder watch. None has a timer of its own. The job does not
wait for them, and an overlapping run still starts them while an earlier run is
busy with the todos.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/driver-checks-in-sweep.ts
```

The proof starts an isolated daemon with its real job processors and a `claude`
stub that lists one running session. `~/.claude/sessions` appears only after
startup. It holds the first todo sweep open, lets the next run finish, then
stops the session, changes a registration file and reads `work.activity.read`
over RPC. Test mode leaves out the other three checks; for those run
[the Computer Use journey](codex-cu-reaper.md), which registers all four.

Pass: no adapter sync before a run passes the todo step, the overlapping run
returns `{"refreshed":false}`, and the list then shows the session as `stopped`
while the first sweep is still processing. `run-status.json` has exit code 0.
