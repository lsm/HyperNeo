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
steps to the unfinished plan, each queued on the line the fixture passes in
and in the place the plan's own worker target names. A removed step whose worker
never started comes back as `todo` when `neo.todo.edit` gives it an instruction
and a target over RPC. The live-job reader excludes unfinished jobs
whose matter is already dropped. The daemon publishes table changes for each
committed write, including the worker targets queued for the reported steps.
Refusals, rollback and replay leave the published table versions unchanged.

The fixture supplies a ledger head and a worker binding. The
[one-card sign-off journey](one-card-plan-signoff.md) drives the scheduler and
worker report. Keep `observed.json`, the proof log and wrapper exit status.
