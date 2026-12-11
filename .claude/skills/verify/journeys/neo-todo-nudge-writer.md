# Idle reminder admission reserves its writer slot before delivery

Use the shared metadata-only setup and disk/cleanup wrapper in SKILL.md:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/todo-nudge-writer.ts verify
```

`EVIDENCE` is a fresh absolute directory outside the disposable daemon run.
The helper owns an ephemeral daemon, two manual synthetic sessions and its
GitHub stub. No provider, model turn, GUI, live data or port 8399 is involved.

The real scheduled refresh sees an adopted worker after 61 idle minutes.
Refusing the claim write with a trigger must keep the public WebSocket snapshot
doing. After removing the trigger, the snapshot must show the todo stalled.
Repeated refreshes must leave the incident alone. Main instrumentation must see
zero queries from the claim or its facts read. The nudge no longer writes the
worker's status; settle stores it once.
The separate neo-todo-waiting-reader journey covers the coding pack waiting
hook. This count does not cover its SQL or the rest of the refresh.
Two writer claims with the same observed facts must reserve one reminder only. Late completion
must preserve a newer activity incident. Runner tests retain successful
delivery at 20/40 minutes and escalation at 60, pack waiting and adopted cards.

The helper holds a synthetic WAL writer lock for 1.2 seconds. Admission waits,
but real `system.health` must respond below 250 ms and loop lag stay below 1 s.
The affected write still fails the 250 ms latency target: report it explicitly.
This contention phase drives the command boundary directly; preceding phases
use the real scheduled job and snapshot. Queue, SQL and clone stages are not
separately attributed.

The wrapper saves JSON and logs before deleting each run's temporary daemon data.
The runner reproductions pin suppression of duplicate reminders during a pending
send and preservation of newer activity when an old delivery completes.

Run the runner, todo-gateway and settlement tests, source types and repository checks.
