# A goal round cut off by a daemon crash resumes after restart

Follow SKILL.md for runtime, resource checks and isolation, after building web
for the checked-out head. Run:

```bash
VERIFY_MOCK_PORT=8714 bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/goal-round-restart.sh 9714
```

The runner launches an isolated daemon with the `goal-round-script-api.ts`
scripted model and creates a goal titled "Restarted goal" with a planner. The
model holds the first request for that goal open, so the round's turn is still
running when the runner kills the daemon with SIGKILL. It then relaunches the
daemon on the same database.

The restart marks the turn interrupted, and the startup sweep leaves the round
open because restart recovery owns that session. Recovery resends the round
prompt after its delay (about three minutes). The model then calls
`goal.round.ask` and ends its turn, and the round closes on idle.

Pass means the round's outcome is `ask` and its only question is the ask's
("Which city do we sell in first?"), not "Round 1 ended without a decision."

Evidence: `evidence/goal-round-restart.txt` and `evidence/before-crash.txt`
(the round session's processing state at the crash).
