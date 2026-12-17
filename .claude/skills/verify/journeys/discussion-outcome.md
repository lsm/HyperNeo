# Record a focused discussion outcome

Use a fresh absolute evidence directory for the isolated daemon.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/ask-one-per-matter.ts outcome
```

The daemon records a decision with 20,000 synthetic todos. Check that the
receipt contains only the two discussion tasks in position order, the saved
decision matches, and mainSql is zero. Compare outcomeMs on the same fixture.
Settling the discussion just before the worker write must refuse the late
edit and preserve the settled outcome. Expect exit 0.
