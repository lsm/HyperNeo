# The oldest database a daemon still opens

Run from the worktree root. No web build is needed.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/upgrade-floor.ts
```

The helper starts real daemons on synthetic databases made from the v0.77.0 schema
fixtures. A v0.77.0 database, with Space off, on, or turned on later, must end with the
same tables, indexes and triggers as a fresh one and keep its session row.

A database without migration 607, and one whose Space migrations never finished, must be
refused with a message that names v0.77.0, and must be left unchanged.

Retain `upgrade-floor.json`, `proof.log` and `run-status.json`.
