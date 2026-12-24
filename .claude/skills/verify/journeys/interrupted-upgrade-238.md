# Finish an upgrade that stopped right after migration 238

Run from the worktree root. No web build is needed.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/interrupted-upgrade-238.ts
```

The helper loads the v0.41.0 schema fixture into a synthetic database. It keeps
marker 238, removes markers 228–237, and adds a space with one workflow step
that still names an old agent, plus one workflow artifact in an old shape.

It then starts real daemons. With Space off, migration 228 stays unmarked, the
step and the artifact stay as they were, and no template appears. With Space on,
228 is marked, the step points at template `migrated.agent.agent-old`, the
artifact has its current shape, and `space.list` finds the old space.

It also starts a fresh database with Space off, one with Space on, and turns
Space on later for the first. Turning Space on later and finishing the old
upgrade must both end with the fresh Space-on tables. `interrupted-upgrade-238.json`
keeps every table list, so a run on another checkout can be compared with
`diff`. Retain that file, `proof.log` and `run-status.json`.
