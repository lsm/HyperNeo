# Build atomic interrupted-start recovery (#8712 core 3a)

Use SKILL.md's resource guard and guarded metadata-only wrapper with existing
dependencies and a fresh absolute evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-start-recovery.ts verify
```

Before construction, the same proof fails because the internal writer command
has no recovery method. This build rung leaves runtime recovery callers
unchanged. It executes only the internal command in a real writer worker and
observes its complete Work cards through `neo.matter.read` over WebSocket.

An injected late ask-stamp failure must roll back the worker ref, state
and question pruning together, without table notifications. Under a held WAL
lock there must be no early receipt or notification; card and health reads
must still answer. Once committed, the card is doing with the recovered worker
and its full Unicode report.

A worker ref bound after candidate discovery must keep its doing card and
must not acquire an interrupted flag. Repeated, missing and competing recovery
calls must produce at most one transition. The build sends no Neo event or
worker dispatch, and recovery admission/state SQL must not execute on main.

Unit coverage includes current todo, done, blocked and removed states, recovery
of earlier interruptions, and the settled-ask removal policy.

The helper closes its transport and daemon in finally and writes
`todo-start-recovery.json`. The wrapper saves evidence and removes the fresh
synthetic HOME/database. No real provider, worker, browser, live database or
latency-target result is claimed. Caller activation and after-commit notice
verification belong to the next rung.
