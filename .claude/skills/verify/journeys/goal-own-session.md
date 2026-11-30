# A goal runs in its own session

`goal.session.create` with `ownSession: true` starts a session for the goal,
under the creating session as its parent.

Run on a build/test host, after building web for the checked-out head:

```bash
VERIFY_MOCK_PORT=8711 bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/goal-own-session.sh 9711
```

The runner launches an isolated daemon with `goal-session-script-api.ts` and
registers the dev-proxy provider. It then runs `goal-own-session.ts`, which
opens root Neo and creates a goal with `ownSession: true`. No model turn is
needed.

Pass means all of these hold:

- the goal owner is a new session titled `Goal: <title>` whose parent is root Neo;
- Neo's goal list includes the goal;
- creating the goal made no schedule;
- the goal session can complete the goal, and its session stays active.

Evidence: `evidence/goal-own-session.json`. Set `VERIFY_KEEP_RUN=1` to copy
it out before the run directory is removed.
