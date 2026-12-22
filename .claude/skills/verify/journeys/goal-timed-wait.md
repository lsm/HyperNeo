# A goal waits for a slow reading

Follow SKILL.md for runtime and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-timed-wait.ts
```

The helper starts a credential-free daemon with its real job processor. It
seeds the initial round session so no model has to choose the wait, calls
`goal.round.wait` with that session's role, and reads `goal.state.get` over RPC.
It checks that an invalid deadline is refused, a valid deadline is saved with
a pending wake, and that an edit starts a round without waiting for the wake.
The returned summary names the saved deadline as the next action, keeps the reading at the saved goal revision and drops it
after the edit. Inspect the saved and changed receipts for both revisions.
It then lets three deadlines elapse. One starts exactly one new round. A step
reopened before its deadline leaves that goal in step wait. The paused goal
stays inactive without starting a round.

Read `goal-timed-wait.json` for the public replies and job receipts.
