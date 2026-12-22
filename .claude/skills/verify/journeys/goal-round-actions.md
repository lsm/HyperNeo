# A goal round ends with one action and its steps reach the sink

Follow SKILL.md for runtime, resource checks and isolation. Run:

```sh
TMPDIR=/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/goal-round-actions.ts
```

The helper starts a real daemon with a fresh HOME/data/DB, a loopback ephemeral
port and the refusing GitHub stub, and leaves its job processor running. It
uses the owner-only local socket for human actions and invokes round operations
through the daemon registry as the planning session. No provider or model is used.

The helper seeds an older goal with a previously approved one-step limit and no automatic rounds, links it to an open ask with
an unanswered yes/no card, configures Neo's todo sink and seeds rounds owned
by one real session. The round actions run as that session, whose caller role
resolves to `goal_round`; the card answer goes over RPC:

- `goal.round.wait` with no open step is `nothing_open`. A met reading
  without a confirmed answer is `met_needs_confirm`.
- Race three `goal.round.step` calls. One hands a step over; the other two
  return `round_closed`. The daemon holds the step open with no sink ref and an
  `ask_not_accepted` note. Only one todo appears after approval.
- On the next round, a stale revision is `goal_changed`, and three more steps
  are `too_many_open_steps`. The brief shows zero remaining out of one.
  Asking for even one extra step returns `step_limit` and leaves only the
  original held step. The round can still ask a question.
- `neo.question.answer` says yes on the ask's card. The re-run submit adds the
  step's todo, and the step stores the todo id as its sink ref.
- `goal.round.ask` writes one unanswered `goal_questions` row. The next brief
  shows the rewritten summary and the round's note. A near reading gets
  `not_met` from `goal.round.complete` and the goal stays active. No action creates a schedule.

- While paused, continuing a settled step sends nothing and preserves the settlement.
- After resume, the settled step still consumes the allowance. A new step is refused.
- A saved worker refuses a follow-up on a done todo through the real
  `neo.todo.continue` operation. The step is open during the send. After refusal,
  the todo is still done and its original settlement is visible with no duplicate
  settle event. A settle report fenced during a refused send is recovered
  from the todo state. Changing the standard prevents another send and preserves
  the previous report. After its step is deleted, continuing the todo returns
  `not_found` and sends no follow-up.

Inspect `goal-round-actions.json` for each reply, the rounds and the question.
