# A worker a later todo reopened is archived again

Use the shared metadata-only setup from SKILL.md with the owned-daemon helper:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-reopened-worker-rearchives.ts verify
```

The helper boots an isolated daemon with its job processor running. A done todo
started a HyperNeo worker; the driver refresh job archives it. The session is then
reopened, as a later send to it does, and a second todo that sent work to the same
worker finishes. The next refresh must archive the worker again.

End state in `todo-reopened-worker.json`: `afterFirst` and `afterLater` are
`archived`, `reopened` is `active`, and `laterRelease` is the archive result
(`ok: true`), not a copy of the first todo's record. No model, provider or real
data is used.
