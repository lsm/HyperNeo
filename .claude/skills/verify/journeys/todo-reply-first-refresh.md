# A worker's reply finishes its todo on the first refresh that sees it

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/compacted-worker-response.ts
```

The daemon asks a `hyperneo` worker what remains through a queued follow-up, so
the first refresh after it is also the one that finds that question in the
worker's session. When the reply is already complete, that same refresh must
finish the todo.

`refreshesAfterReply` in `compacted-worker-response.json` counts the refresh
jobs that started between the worker's reply and the todo finishing. It must be
1. A second refresh can be many minutes away, because one refresh runs at a time.
