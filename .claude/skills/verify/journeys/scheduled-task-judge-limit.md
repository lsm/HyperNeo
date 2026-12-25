# A scheduled task waits when the model judge is out of usage

A scheduled task opens its todo while the judge model has hit its usage limit. The todo
must wait until a minute after the reset the refusal names, then pick a model again and
start without anyone retrying it.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  "$PWD/.claude/skills/verify/scheduled-task-judge-limit.ts"
```

The helper fires a real saved schedule in an isolated daemon. The SDK is stubbed: it
answers only the judge call, first with the limit and then with a pick, and refuses
worker turns. The clock is moved past the reset and the daemon's own refresh job runs.

Require exit zero. In `scheduled-task-judge-limit.json`, `refused` is blocked by `waiting`
and `after` is `doing` on the judge's pick.
