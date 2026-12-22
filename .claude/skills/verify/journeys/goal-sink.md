# Neo's todo sink takes a goal step and reports its todo back

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-sink.ts
```

The helper starts a real daemon with a fresh HOME/data/DB, a loopback ephemeral
port and the refusing GitHub stub, and keeps its job processor running. No
provider or model is set up, so a started worker fails with `unsupported_model`.

The helper creates a goal with the Neo todo sink, then seeds
`goal_steps` rows and two open asks straight into the
run's DB, one of them with an unanswered proposal card. It builds Neo's todo
sink in-process against the daemon's own operation registry, then:

- Pause over RPC before submit and verify zero todos. Resume over RPC.
  The queued step must automatically add one todo through `neo.todo.add`, with the
  `core.goal_step` check and the step preamble; a retry returns the same ref
  and adds nothing. `neo.todo.read` over RPC shows the todo.
- The daemon starts the todo and it fails for want of a model; the report jobs
  settle the step `failed` with that reason as the handoff.
- Removing the todo settles the step again as `dropped`, with the removal
  reason as the handoff.
- `submit` on the ask whose card is unanswered returns `held`
  (`ask_not_accepted`) and adds no todo.

Inspect `goal-sink.json`: `reports` lists every queued report in order with
its `neo_todos` revision.

The helper also pauses a goal and seeds a queued step. The daemon
must refuse the worker claim before and after restarting on the same database.
Check that the todo still has no start time, then resume over RPC. The original
todo must start automatically and reject a duplicate claim.
