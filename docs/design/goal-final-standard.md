# Goals: the final standard

Status: proposal. Design only; no code in this PR. Extends
[goal-work.md](goal-work.md) and changes nothing else in it.

## Problem

A goal round can end with `goal.round.complete {evidence}`, where evidence
is any non-empty string. Nothing says what the goal is measured against,
nothing records a reading when a step settles, and a settle that lands
while a round is running does not stop that round from completing the goal
on an older picture. `doneTest` is optional when metrics are given, so a
goal can have no written standard at all.

## The standard

The goal's existing `doneTest` is its one final standard: a sentence that
a reading can say is met or not (`5 teams use it weekly`, `p95 under
200 ms on the release build`). Metrics stay as context, not as a second
standard.

- `goal.session.create` with a planner refuses a missing or empty
  `doneTest` (`done_test_required`). Goals without a planner keep today's
  rule.
- The standard changes only through `goal.session.update`, which already
  bumps the revision and writes an `edit` event, so a round that read the
  old standard is refused with `goal_changed`.

## When it is re-measured, and by whom

Every step settle writes a `settle` event, which already puts the goal in
`think` and starts a round. That round is the re-measure. No other actor
measures, and nothing new is scheduled.

- The step's worker does the work and owns any merge, under its
  repository's own merge rule. A step whose work ends in a merge names the
  merge in its `doneWhen`, so it settles `done` only after the merge, and
  its handoff carries the merged reference. Goals never watches a
  repository; the settle event is the merge as goals sees it.
- The round reads the standard and the settles, and records the reading.
  A round only thinks, so when no handoff gives a fresh reading, the round
  hands off a step whose `doneWhen` is the reading itself, or asks the
  human when only they can read it.
- The step preamble gains one sentence: when the step can observe the
  goal's done-when, its handoff states the reading.

## The reading

Every round action carries one `measure`, stored on the round:

```ts
measure: {
  observed: string;  // the reading in the standard's own terms
  verdict: 'met' | 'near' | 'far' | 'unknown';
  from: number[];    // goal_events seqs the reading rests on
}
```

- `observed` is what was seen, not a plan: `3 of 5 teams used it this
week (step "count users" handoff)`.
- `from` lists the settle, answer or edit events the reading comes from.
  Each must be an event of this goal. It may be empty only with `unknown`.
- `goal_rounds` gains one column, `measure` (JSON). The `complete` event's
  detail becomes `{roundId}`, so the reading is recorded once, on the
  round.
- The brief shows each recent round's `observed` and `verdict` beside its
  note, so the next round starts from the last reading.

## Verdict to action

The four actions stay; only `complete` changes its input
(`evidence` becomes `measure`). No new action, no child ask.

| Verdict   | Allowed actions       | Meaning                                                     |
| --------- | --------------------- | ----------------------------------------------------------- |
| `met`     | `complete` only       | the standard is met; the goal ends                          |
| `near`    | `step`, `wait`, `ask` | continue: hand off the next slice                           |
| `far`     | `step`, `wait`, `ask` | split: hand off smaller steps, each with its own `doneWhen` |
| `unknown` | `step`, `wait`, `ask` | hand off a reading step, or ask the human                   |

`admitRoundAction` gains three refusals, all pure over facts it already
reads plus the events after the round's cursor:

- `not_met`: `complete` without verdict `met`;
- `met_must_complete`: verdict `met` on any other action;
- `unmeasured_settle`: `complete` while a settle event above the round's
  `event_cursor` is missing from `from`. The round reads the brief again,
  which shows that settle, and decides again. This closes the race where a
  late settle could not stop an older reading from completing the goal.

A bad `from` (an unknown seq or another goal's) is refused as
`bad_measure`.

**Why no child ask.** A split is already expressible: `goal.round.step`
hands off up to three steps, each with its own `doneWhen`, and a `plan`
step can break a larger piece down first. Each step becomes one todo with
its own check on the goal's ask, which is what a child ask with its own
standard would give. A child ask would make goals call into Neo, which
`lib/goals` must not import, and would add a second identity for the same
piece of work.

**Scope.** This covers goal rounds only. The ask-level rule for ordinary
Neo asks (re-measure after each merge, then close, continue or split)
reuses this reading format in a later design once this one has run.

## Placement

| Pipeline                                        | Change                                                                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `goal.session.create`                           | `requireGoalDoneTest` needs `doneTest` when a planner is given                                                                           |
| `goal.round.step` / `ask` / `wait` / `complete` | input gains `measure`; `complete` drops `evidence`; `admitRoundAction` gains the refusals above; the write stores `measure` on the round |
| `goal.round.brief`                              | recent rounds show their reading                                                                                                         |
| `goal.step.brief`                               | the preamble sentence above                                                                                                              |

`goals/round.md` gains: state the reading of the done-when in every
action; complete only when it is met; when it is far, hand off smaller
steps with their own done-when.

One migration adds `goal_rounds.measure`. Existing rounds keep it null and
existing goals keep their `doneTest` as it is.

## Acceptance tests

The builder ships these as tests that call the named operation, plus one
isolated-daemon run.

1. `goal.session.create` with a planner and no `doneTest` returns
   `done_test_required`; with a `doneTest` it creates the goal.
2. `goal.round.complete` with verdict `near` returns `not_met`, and the
   goal stays active.
3. `goal.round.step` with verdict `met` returns `met_must_complete`.
4. `goal.round.complete` with `from` naming a seq of another goal, or an
   empty `from` with a verdict other than `unknown`, returns
   `bad_measure`.
5. A step settles after a round starts. That round's `complete` without the
   settle's seq returns `unmeasured_settle`; after `goal.round.brief`
   shows it, `complete` naming it is accepted.
6. A repeated `complete` on the same round returns `round_closed`, and a
   repeated report at the same revision writes no second settle event, so
   one settle never completes a goal twice.
7. After any accepted action the round's `measure` reads back unchanged,
   the next round's brief shows that round's `observed` and `verdict`, and
   the `complete` event's detail is `{roundId}`.
8. Isolated daemon: create a goal with a planner, Neo's todo sink and a
   `doneTest`; a step settles `done` with a handoff that states the
   reading; the next round starts on its own, completes with verdict `met`
   and `from` naming that settle, and the goal reads back `completed` with
   that reading on its last round.
