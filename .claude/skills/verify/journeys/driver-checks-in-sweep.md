# Driver housekeeping while the todo sweep is busy

One minute tick runs four checks and schedules the next session sync and todo
sweep. The sweep is due five seconds before the checks, which keep their
minute cadence even when a sweep is still waiting.
The checks cover Claude starter keep-alive, idle background sessions, leaked
Codex Computer Use processes, and the Claude registration folder watch.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/driver-checks-in-sweep.ts
```

The isolated daemon uses a synthetic Claude session. The registration folder
appears after startup. Both sweep slots are held in session scans. The helper
stops the synthetic session and changes a registration file while the slots
are still occupied.

Pass: `work.activity.read` shows the session as `stopped`, both slots are
occupied, and one sweep is queued. Check exit code 0 in `run-status.json`.
Test mode runs only the folder watch in this journey. The
[Computer Use journey](codex-cu-reaper.md) covers registration of all four checks.
