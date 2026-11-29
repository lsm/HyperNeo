# A goal round ends with one action and its steps reach the sink

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-round-actions.ts
```

The helper starts a real daemon with a fresh HOME/data/DB, a loopback ephemeral
port and the refusing GitHub stub, and leaves its job processor running. It
calls operations over the owner-only local socket. No provider or model is used.

Root Neo creates a goal. Until rounds start on their own and goals record their
sink, the helper links the goal to an open ask with an unanswered yes/no card,
writes Neo's todo sink into `neo_goals.sink`, and seeds `goal_rounds` rows owned
by one real session. The round actions run as that session, whose caller role
resolves to `goal_round`; the card answer goes over RPC:

- `goal.round.wait` with no open step is `nothing_open`.
- `goal.round.step` hands one step over, and a second action on the same round
  is `round_closed`. The daemon's `goal.step.submit` job holds the step: it
  stays open with no sink ref and an `ask_not_accepted` note.
- On the next round, a stale revision is `goal_changed`, and three more steps
  are `too_many_open_steps`.
- `neo.question.answer` says yes on the ask's card. The re-run submit adds the
  step's todo, and the step stores the todo id as its sink ref.
- `goal.round.ask` writes one unanswered `goal_questions` row. The next brief
  shows the rewritten summary and the round's note, and `goal.round.complete`
  closes the goal and removes its work and review schedules.

Inspect `goal-round-actions.json` for each reply, the rounds and the question.
