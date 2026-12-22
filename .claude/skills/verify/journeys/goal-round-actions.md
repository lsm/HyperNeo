# A goal round ends with one action and its steps reach the sink

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-round-actions.ts
```

The helper starts a real daemon with a fresh HOME/data/DB, a loopback ephemeral
port and the refusing GitHub stub, and leaves its job processor running. It
calls operations over the owner-only local socket. No provider or model is used.

The helper seeds a goal without automatic rounds, links it to an open ask with
an unanswered yes/no card, configures Neo's todo sink and seeds rounds owned
by one real session. The round actions run as that session, whose caller role
resolves to `goal_round`; the card answer goes over RPC:

- `goal.round.wait` with no open step is `nothing_open`. A met reading
  without a confirmed answer is `met_needs_confirm`.
- `goal.round.step` hands one step over, and a second action on the same round
  is `round_closed`. The daemon's `goal.step.submit` job holds the step: it
  stays open with no sink ref and an `ask_not_accepted` note.
- On the next round, a stale revision is `goal_changed`, and three more steps
  are `too_many_open_steps`.
- `neo.question.answer` says yes on the ask's card. The re-run submit adds the
  step's todo, and the step stores the todo id as its sink ref.
- `goal.round.ask` writes one unanswered `goal_questions` row. The next brief
  shows the rewritten summary and the round's note. A near reading gets
  `not_met` from `goal.round.complete` and the goal stays active. No action creates a schedule.

- While paused, continuing a settled step sends nothing and preserves the settlement.
- After resume, a saved worker refuses a follow-up on a done todo through the real
  `neo.todo.continue` operation. The step is open during the send. After refusal,
  the todo is still done and its original settlement is visible with no duplicate
  settle event. A settle report fenced during a refused send is recovered
  from the todo state. Changing the standard prevents another send and preserves
  the previous report. After its step is deleted, continuing the todo returns
  `not_found` and sends no follow-up.

Inspect `goal-round-actions.json` for each reply, the rounds and the question.
