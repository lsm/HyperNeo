# A refused worker cleanup is not retried on every pass

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-release-refused-cost.ts verify
```

The isolated daemon holds one finished todo whose worker has refused to archive
for an hour. The helper runs the real driver refresh job 30 times in a row and
counts archive attempts and the todo lookups they cost on the main thread.

End state, in `observed.json`: `attempts` is 1, because the next try is due only
after ten minutes. Without the growing wait it is 30, with 90 lookups. The
synthetic home has no Claude Code, so the refusal reads `unreachable`.
