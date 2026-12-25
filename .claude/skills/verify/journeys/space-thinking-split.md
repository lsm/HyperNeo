# Upgrade saved thinking levels with Space off, then on

Run from the worktree root. No web build is needed.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/space-thinking-split.ts
```

The helper loads the v0.41.0 schema fixture and adds a session, a Space agent and
a workflow step with old thinking names, then starts real daemons.

With Space off the session is converted, `migration_566` is marked, and the Space
rows wait. With Space on the Space rows are converted and `space_migration_566`
is marked. Running the Space half again on the converted database changes nothing.

Retain `space-thinking-split.json`, `proof.log` and `run-status.json`.
