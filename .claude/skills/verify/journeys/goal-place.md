# A goal with a planner opens its first round as a round session

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-place.ts
```

The helper starts a real daemon with a fresh HOME/data/DB, a loopback ephemeral
port and the refusing GitHub stub, and leaves its job processor running. It
calls operations over the owner-only local socket. No provider or model is used.

- Root Neo creates a goal with a planner and a sink over RPC; the goal keeps
  both. The `goal.place` job opens round 1 at the goal's last event and
  revision and queues one `goal.round.start` job.
- An edit while round 1 is open queues a second place job but no second round.
- A goal without a planner is placed and opens no round.
- The helper points round 1 at a session it creates itself, so the check does
  not depend on the round's own session (see `goal-round-start.md`). That session resolves to `goal_round`; another resolves to
  `universal_read` and cannot ask on the round. The round session cannot
  change the goal through `goal.session.update`, but its `goal.round.ask` is
  accepted. Once the round ends, its session falls back to `universal_read`.

- With the processor stopped, queue a round and pause its goal over RPC.
  The queued round must no longer admit a start. Resume over RPC and verify
  that only the fresh round can start.

Inspect `goal-place.json` for the round, the place jobs and each caller's reply.
