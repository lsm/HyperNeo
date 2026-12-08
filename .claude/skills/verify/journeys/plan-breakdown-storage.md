# Durable plan breakdown storage

Run the construction proof with the shared isolation setup in `../SKILL.md`.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/plan-breakdown-storage.ts
```

The helper exercises the registered database gateway of an isolated daemon and
reads the resulting todos through `neo.matter.read` over WebSocket. It checks
concurrent queue requests and a replay after daemon restart, a refusal from a
different worker, an empty report, and rollback when a second step cannot be
inserted. A valid receipt finishes the breakdown and attaches two ordinary
steps to the unfinished plan. The live-job reader excludes unfinished jobs
whose matter is already dropped. The daemon publishes table changes for each
committed write. Refusals, rollback and replay leave the published table
versions unchanged.

The fixture supplies a ledger head and a worker binding. The scheduler and worker
report entry points are wired and verified in the next slice. Keep
`observed.json`, the proof log and wrapper exit status.
