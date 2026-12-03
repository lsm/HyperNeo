# Goals: the final standard

Status: proposal. Design only; no code in this PR. Extends
[goal-work.md](goal-work.md) and changes nothing else in it.

## Problem

A goal round can end with `goal.round.complete {evidence}`, where evidence
is any non-empty string. Nothing says what the goal is measured against,
nothing records a reading when a step settles, and a settle that lands
while a round is running does not stop that round from completing the goal
on an older picture. With metrics, a goal needs no written standard.

## The standard

The goal's existing `doneTest` is its one final standard: a sentence that
a reading can say is met or not (`5 teams use it weekly`, `p95 under
200 ms on the release build`). Metrics stay as context, not as a second
standard.

- `goal.session.create` refuses a planner goal with no `doneTest`
  (`done_test_required`), even when it has metrics. `goal.session.update`
  refuses only a patch that clears `doneTest` on a planner goal; patches
  that do not touch it, such as the Goals UI's status-only pause, resume
  and stop, pass. Goals without a planner keep today's rule.
- A migrated planner goal with no `doneTest` can only request one: its
  rounds admit only `ask` (`no_standard` otherwise), and that ask is
  stored as the goal's standard question (`goal_questions.standard = 1`).
  Answering that question, and no other, records the answer as
  `doneTest`; the migration's question and every other answer leave it
  empty.
- The standard is set or changed only by `goal.session.update` or that
  one answer. Both bump the revision and write an `edit` event, so a round
  that read the old standard is refused with `goal_changed`.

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
  from: number[];    // seqs of this goal's events the reading rests on
}
```

- `observed` is what was seen, not a plan: `3 of 5 teams used it this
week (step "count users" handoff)`.
- `from` lists the settle, answer or edit events the reading comes from.
  Seqs are numbered per goal, so each is looked up as (round's goal, seq);
  the same number on another goal never matches. Any existing seq of this
  goal is valid, including the settle at the round's own cursor that woke
  it. `from` may be empty only with `unknown`.
- Every event line, rendered by the shared `eventLines` in the round and
  step briefs, starts with its seq (`#12`), so the round can cite it.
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

`admitRoundAction` gains these refusals, pure over facts it already reads
plus this goal's event seqs and the settle seqs above the round's cursor.
The repository's `act` already re-runs it inside the write transaction:

- `not_met`: `complete` without verdict `met`;
- `met_must_complete`: verdict `met` on any other action;
- `unmeasured_settle`: `complete` while a settle event above the round's
  `event_cursor` is missing from `from`. The round reads the brief again,
  which shows that settle, and decides again. This closes the race where a
  late settle could not stop an older reading from completing the goal.
- `bad_measure`: a `from` seq this goal does not have, or an empty `from`
  with a verdict other than `unknown`;
- `no_standard`: any action but `ask` on a goal with no `doneTest`.

**Why no child ask.** A split is already expressible: `goal.round.step`
hands off up to three steps, each with its own `doneWhen`, and a `plan`
step can break a larger piece down first. Each step becomes one todo with
its own check on the goal's ask, which is what a child ask with its own
standard would give. A child ask would make `lib/goals` call into Neo and
add a second identity for the same work.

**Scope.** Goal rounds only; ordinary Neo asks may reuse this reading
format in a later design.

## Placement

| Pipeline                                        | Change                                                                                                                                                                                                     |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `goal.session.create` / `update`                | create needs `doneTest` for a planner goal; update refuses clearing it                                                                                                                                     |
| `goal.answer`                                   | the answer to a `standard` question on a goal with no `doneTest` sets it                                                                                                                                   |
| `goal.round.step` / `ask` / `wait` / `complete` | input gains `measure`; `complete` drops `evidence`; `admitRoundAction` gains the refusals above; the write stores `measure` on the round; `ask` on a goal with no `doneTest` marks its question `standard` |
| `goal.round.brief`                              | event lines carry their seq; recent rounds show their reading                                                                                                                                              |
| `goal.step.brief`                               | the preamble sentence above; event lines carry their seq (shared `eventLines`)                                                                                                                             |

`goals/round.md` gains: state the reading of the done-when in every
action; complete only when it is met; when it is far, hand off smaller
steps with their own done-when; when the brief shows no done-when, ask
the human for it and nothing else, since the answer becomes it.

One migration adds `goal_rounds.measure` and `goal_questions.standard`;
existing rows keep null and 0.

## Acceptance tests

Tests call the named operation; 9 is an isolated-daemon run.

1. `goal.session.create` with a planner and metrics but no `doneTest`,
   and `goal.session.update {doneTest: null}` on a planner goal with
   metrics, both return `done_test_required`; `goal.session.update
{status: 'paused'}` on a migrated planner goal with no `doneTest` is
   accepted.
2. `goal.round.complete` with verdict `near` returns `not_met`, and the
   goal stays active.
3. `goal.round.step` with verdict `met` returns `met_must_complete`.
4. Goals A and B both have seq 1, and only B has seq 5. A's `complete`
   with verdict `met` returns `bad_measure` for `from: [5]` or `from: []`,
   and is accepted with `from: [1]`.
5. A step settles after a round starts. That round's `complete` without the
   settle's seq returns `unmeasured_settle`; after `goal.round.brief`
   shows it, `complete` naming it is accepted.
6. A repeated `complete` on the same round returns `round_closed`, and a
   repeated report at the same revision writes no second settle event, so
   one settle never completes a goal twice.
7. After any accepted action the round's `measure` reads back unchanged,
   the next round's brief shows that round's `observed` and `verdict`, and
   the `complete` event's detail is `{roundId}`.
8. A migrated planner goal with no `doneTest` and its migration question:
   answering the migration question leaves `doneTest` empty; `step`
   returns `no_standard`; `ask` is accepted, `goal.answer` on that
   question sets `doneTest` to the answer with an `edit` event, and the
   next round may `step`.
9. Isolated daemon, extending the goal step handoff journey: create a
   goal with a planner, Neo's todo sink and a `doneTest`; a step settles
   `done` with a handoff that states the reading; the next round starts on
   its own, its brief shows the settle's seq, it completes with verdict
   `met` and `from` naming that seq, and the goal reads back `completed`
   with that reading on its last round.
