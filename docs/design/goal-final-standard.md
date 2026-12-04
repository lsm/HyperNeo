# Goals: the final standard

Status: proposal. Design only; no code in this PR. Extends
[goal-work.md](goal-work.md) and changes nothing else in it.

## Problem

A round can end a goal with `goal.round.complete {evidence}` and any
string: no standard is named, no reading is kept, the planner alone
decides, and a settle that lands mid-round cannot stop it.

## The standard

The goal's existing `doneTest` is its one final standard, a sentence a
reading can call met or not (`5 teams use it weekly`). Metrics are context.

- `goal.session.create` refuses a planner goal with no `doneTest`
  (`done_test_required`), even when it has metrics. `goal.session.update`
  refuses only a patch that clears `doneTest` on a planner goal; patches
  that do not touch it, such as the Goals UI's status-only pause, resume
  and stop, pass. It also refuses setting a planner goal's status to
  `completed` (`complete_via_round`): only `goal.round.complete` ends one.
  Goals without a planner keep today's rule.
- A migrated planner goal with no `doneTest` can only request one: its
  rounds admit only `ask` (`no_standard` otherwise), stored as the goal's
  standard question (`goal_questions.purpose = 'standard'`). Only its
  answer becomes `doneTest`; the migration's question and other answers
  leave it empty.
- The standard is set or changed only by `goal.session.update` or that
  one answer. Both bump the revision and write an `edit` event, so a round
  that read the old standard is refused with `goal_changed`.

## When it is re-measured, and by whom

Every step settle writes a `settle` event above the last round's cursor.
`placeOf` starts a round once no question is unanswered (`human`) and no
round is running (`thinking`); that round is the re-measure. A settle that
lands while a card or round is open waits for it, and is handled as in the
confirm and `unmeasured_settle` rules below. No other actor measures, and
nothing is scheduled except the one-shot wake of a timed wait below.

- The step's worker owns any merge, under its repository's merge rule. A
  step ending in a merge names it in its `doneWhen`, so it settles `done`
  only after the merge, with the merged reference in its handoff. Goals
  never watches a repository; the settle event is the merge.
- The round records the reading. A round only thinks, so without a fresh
  reading in a handoff it hands off a step whose `doneWhen` is the
  reading, or asks the human. The step preamble gains one sentence: when
  the step can observe the goal's done-when, its handoff states it.

## The reading

Every round action carries one `measure`, stored on the round:

```ts
measure: {
  observed: string;  // the reading in the standard's own terms
  verdict: 'met' | 'near' | 'far' | 'unknown';
  from: number[];    // seqs of this goal's events the reading rests on
}
```

- `observed` is what was seen, not a plan: `3 of 5 teams this week`.
- `from` lists the settle, answer or edit events the reading comes from,
  looked up as (round's goal, seq), since seqs are numbered per goal. Any
  existing seq of this goal is valid, including the settle at the round's
  own cursor. `from` may be empty only with `unknown`.
- Every event line, rendered by the shared `eventLines` in the round and
  step briefs, starts with its seq (`#12`), so the round can cite it.
- `goal_rounds` gains `measure` (JSON); the `complete` event's detail
  becomes `{roundId}`, so the reading is recorded once. The brief shows
  each recent round's `observed`, `verdict` and `from` beside its note,
  so a later round can cite events older than its own window.

## Verdict to action

The four actions stay; `complete` changes its input (`evidence` becomes
`measure`) and `wait` gains an optional `until`. No new action, no child
ask.

A goal never completes on the planner's judgment alone. A `met` round with
no step open can only `ask`, stored as a confirm question (`purpose =
'confirm'`, `round_id` = the asking round) and carded by Neo as yes/no.
The card shows
the asking round's stored `measure.observed`, and `complete` must carry
that same `observed`; the yes confirms it as of its anchor: the highest
seq among the asking round's `event_cursor` and its `measure.from`.

`goal.answer` admits a confirm answer only from Neo's card-answer job
(`internal`, role `neo`, no session); every other caller, the local user's
direct RPC included, gets `card_only`. The Goals UI answers the Neo card
itself (`neo.question.answer`), so nothing is lost. Neo opens the confirm
card with a new cause, `NEO_GOAL_CONFIRM`:

- While it is open, Neo cannot replace or retire it, as for
  `NEO_PLAN_SIGNOFF`: `requireNeoQuestionReplaceable` refuses replacing,
  `neo.question.retire` refuses retiring (`human_decision_required`) and
  `neo.question.retire-when` skips it. So a yes always answers the card
  that shows its own round's `observed`, and the card is never left
  unanswerable. A later `met` reading asks a new
  confirm question bound to its own round.
- The card is button-only, like a proposal: only its yes or no button
  answers it. `answerQuestion` already receives `by: 'button' | 'chat'`;
  `queueNeoGoalAnswer` carries it as `answeredBy`, and `goal.answer`
  refuses a confirm answer that is not by button (`button_only`).
  `NEO_GOAL_CONFIRM` is one of the button-only cards of
  `card-free-reply.md`, so its predicate covers both chat paths: intake
  (`recordNeoReplyAnswer`, which today already skips
  `isHumanWorkDecision`) and the new `neo.question.recordReply`. Neither
  records a chat answer on the card. A typed reply stays a chat message:
  Neo answers a question back, and the card stays open for the button. So typed words
  never end a goal, and no reading of them can turn a no into a yes.

A `complete` may cite only a `yes` to the goal's latest confirm question.
A newer confirm question (a newer `met` reading), a `no`, any `settle`,
or an `edit` whose detail changes `doneTest` (status-only edits such as
pause and resume do not), above that anchor, including one that lands
while the card is open, supersedes it: the next round reads `near` or
`far` and continues, or reads `met` again and asks again.

| Verdict   | Allowed actions                                          | Meaning                                                       |
| --------- | -------------------------------------------------------- | ------------------------------------------------------------- |
| `met`     | `wait` while steps are open, then `ask`, then `complete` | the human confirms the final state; only then the goal ends   |
| `near`    | `step`, `wait`, `ask`                                    | continue: hand off the next slice, or wait for a slow reading |
| `far`     | `step`, `wait`, `ask`                                    | split: hand off smaller steps, each with its own `doneWhen`   |
| `unknown` | `step`, `wait`, `ask`                                    | hand off a reading step, or ask the human                     |

`admitRoundAction` gains these refusals, first match wins, over facts it
reads plus all of the goal's events by seq (not only those above the
cursor) and its latest confirm question; `act` re-runs it in the write:

- `not_met`: `complete` without verdict `met`;
- `unmeasured_settle`: `complete`, or `ask` with verdict `met`, while a
  settle event above the round's `event_cursor` is missing from `from`;
  the round re-reads the brief, which shows it, and decides again. So a
  settle that lands mid-round is either cited, and inside the anchor, or
  refused before the card opens; the human is asked once per reading;
- `steps_open`: `ask` or `complete` with verdict `met` while a step is open;
- `met_needs_confirm`: verdict `met` on `step`, or on `wait` with no step
  open (a met reading cannot defer the confirm); or `complete` whose
  `from` lacks a `yes` to the latest confirm question, whose
  `observed` differs from the confirmed one, or when it is superseded;
- `bad_measure`: a `from` seq this goal does not have, or an empty `from`
  with a verdict other than `unknown`;
- `no_standard`: any action but `ask` on a goal with no `doneTest`;
- `nothing_open` (today's) only for `wait` with no step open and no
  `until`; `bad_until`, `wait_unchanged` as below.

**Open steps at the end.** Steps run to completion; nothing is cancelled,
since the sink contract has no cancel. `ask` and `complete` on a `met`
reading are refused while any step is open (`steps_open`, a check dev
lacks today), so the human confirms, and the goal ends on, a state no step
can still change. A step that reopens later settles again and supersedes
the yes as above.

A reopen must be visible before its work resumes. `retry` in
`todo-runner.ts` has two branches: with a saved worker, `proceed` sends
or queues its follow-up before any todo write; without one, it resets
the todo and calls `start`, which dispatches a new worker. So `retry`,
before either branch, and `proceed` first call one write in Neo's todo
sink that checks
the goal is not `completed` or `archived` (a paused goal's step still
reopens), reopens the step (`GoalStepRows.saveStatus`) and bumps
the todo's `revision`, fencing older queued settles. If it commits first,
`complete` gets `steps_open`; otherwise the continue returns
`goal_completed` with nothing sent or started.

Stated limit: a follow-up that is then never delivered (the worker closed
after queue admission) leaves the step open, not working, with its todo
failed. Nothing settles it automatically; `steps_open` blocks completion
and Neo's existing failed-todo path retries or removes it, which settles
the step. It is delayed, never lost.

**Slow readings.** Today `wait` needs an open step, and a goal with none
goes straight back to `think` (`goal-round-admit.ts`), so a reading that
moves only over days loops into steps or asks. With no step open,
`goal.round.wait {reason, until}` waits on the clock: `until` must be
after now and at most 30 days ahead (`bad_until`). The round stores it in
`goal_rounds.wait_until` and enqueues, with a plain `enqueue` (one job per
timed wait, never deduplicated), a delayed job on a new `goal.wake` queue
(`runAt = until`) that runs `goal-place`; a separate queue keeps it
from absorbing the immediate `goal.place` jobs events enqueue. `placeOf`
gains the last round's `waitUntil` and `now`: with nothing new and no
step open, the goal stays in `wait` until `now >= waitUntil`.

The wait stops at `until`, at any new goal event (a newer seq already
wins in `placeOf`), or when the goal is paused or stopped. `wait_unchanged`
refuses a fourth timed wait in a row with the same `observed` as the last
three, so a reading that never moves goes to the human or gets a step.

**Why no child ask.** `goal.round.step` already splits into up to three
steps with their own `doneWhen`; a child ask would make `lib/goals` call
into Neo and add a second identity for the same work.

**Scope.** Goal rounds only; ordinary Neo asks may reuse this later.

## Placement

| Pipeline                                        | Change                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `goal.session.create` / `update`                | create needs `doneTest` for a planner goal; update refuses clearing it or setting `completed`                                                                                                                                                                                                      |
| `goal.answer`                                   | a `standard` answer sets an empty `doneTest`; a `confirm` answer comes from Neo's card job only, by button (`button_only`)                                                                                                                                                                          |
| `goal.round.step` / `ask` / `wait` / `complete` | input gains `measure`; `complete` drops `evidence`; `admitRoundAction` gains the refusals above; the write stores `measure` on the round; `ask` marks its question `standard` on a goal with no `doneTest`, else `confirm` with its `round_id` on a `met` reading |
| `goal-place` / new `goal.wake` job              | `placeOf` reads `waitUntil` and `now`; the job re-runs `goal-place` at `until`                                                                                                                                                                                                                     |
| `goal.round.brief`                              | event lines carry their seq; recent rounds show their reading                                                                                                                                                                                                                                      |
| `goal.step.brief`                               | the preamble sentence above; event lines carry their seq (shared `eventLines`)                                                                                                                                                                                                                     |

`goals/round.md` gains: state the reading of the done-when in every
action; when it is met, ask the human to confirm the reading, and
complete only citing their button yes; when it is far, hand off smaller
steps with their own done-when; when the brief shows no done-when, ask
the human for it and nothing else, since the answer becomes it; when a
slow reading cannot change before a later date, wait until then.

Neo creates planner goals, so its `goal.session.create` template in
`neo/system/root.md` gains `doneTest:<the human's done-when>`, and the
`doneTest` field description in `session-goal-operations.ts` becomes
"Required for a planner goal, or when metrics are empty."

One migration adds `goal_rounds.measure`, `goal_rounds.wait_until`,
`goal_questions.purpose` and `goal_questions.round_id`; existing rows
keep null. In `lib/neo`: the goal card handler (`goal-sink.ts`) opens a
yes/no `NEO_GOAL_CONFIRM` card for a `confirm` question,
`question-operations.ts` refuses replacing or retiring it,
`question-retirement.ts` skips it, `queueNeoGoalAnswer`
carries `answeredBy`, `intake.ts` skips the
confirm card, and `todo-runner.ts` calls the reopen write before
it continues a goal-step todo, on both `retry` branches.

## Slices

Each slice is off fresh `dev`, near 300 production lines, and usable when
it ships: a goal keeps running on every slice. The files it touches today:
`goal-round-admit.ts` (61 lines), `goal-round-actions.ts`, `goal-place.ts`,
`goal-answer.ts` and `session-goal-operations.ts` (473) in `lib/goals`;
`goal-sink.ts` (431), `question-operations.ts` (1130),
`question-retirement.ts` (85), `intake.ts` (770) and `todo-runner.ts`
(2092) in `lib/neo`.

1. **Standard required:** `done_test_required` and `complete_via_round`
   in `goal.session.create` and `update`, Neo's create template and the
   `doneTest` field text. Tests 1 and the `complete_via_round` case of 3.
2. **Reopen fence:** the reopen write in Neo's todo sink, called by both
   `retry` branches and `proceed` in `todo-runner.ts`, returning
   `goal_completed`. It guards today's `complete` too. The race cases of 5.
3. **The reading:** the migration (all four columns), `measure` on the
   four actions stored on the round, `complete` taking `measure` in place
   of `evidence`, seqs in `eventLines`, readings in the round brief,
   `bad_measure`, `no_standard` and the standard question, and the
   prompt line to state the reading. Tests 4, 8 and 9.
4. **The confirm card in Neo:** `NEO_GOAL_CONFIRM` opened by `goal-sink.ts`
   for a `confirm` question, refused in replace and retire, skipped by
   `retire-when`, added to the button-only predicate, and `answeredBy`
   carried by `queueNeoGoalAnswer`. No goal asks a confirm question yet, so
   nothing changes for the human. The card cases of 3. It merges only
   after the `card-free-reply.md` implementation of the button-only
   predicate and `neo.question.recordReply` is on `dev`, so the cause joins
   that one predicate and both chat paths refuse it from the first day.
   That design is merged; its code is not.
5. **The confirm gate in Goals:** `ask` on a `met` reading writes the
   confirm question; `not_met`, `steps_open`, `unmeasured_settle` and
   `met_needs_confirm`; `card_only` and `button_only` in `goal.answer`;
   the prompt lines to ask and complete. Tests 2, 3, 5, 6 and 7. Needs 3
   and 4.
6. **Slow readings:** `wait {until}`, the `goal.wake` queue, `placeOf`
   reading `waitUntil`, `bad_until` and `wait_unchanged`, and the prompt
   line. Test 10. Needs 3.

Test 11 rides the last of 5 and 6 to merge.

## Acceptance tests

Tests call the named operation; 11 is an isolated-daemon run.

1. `goal.session.create` with a planner and metrics but no `doneTest`,
   and `goal.session.update {doneTest: null}` on a planner goal with
   metrics, both return `done_test_required`; a status-only
   `goal.session.update` on a planner goal with no `doneTest` passes.
2. `goal.round.complete` with verdict `near` returns `not_met`, and the
   goal stays active.
3. `met_needs_confirm` for: verdict `met` on `step`, or on `wait` with no
   step open; `complete` citing
   only a settle; citing a `no`; citing an old `yes` after a newer confirm
   was answered `no`; citing a `yes` after an `edit` of `doneTest` (a
   pause then resume leaves the yes valid); and
   citing a `yes` when a settle landed while its card was open; and a
   valid `yes` with a different `observed`. `goal.answer {answer: 'yes'}`
   on a confirm question from a Neo session, a plain session or the local
   RPC returns `card_only`. A typed reply to the confirm card, "yes, all
   five teams use it weekly" or "no, it still lacks X", leaves the card
   open and records nothing, through intake and through a direct
   `neo.question.recordReply` call with `answer: 'yes'`, which is refused
   as button-only; `goal.answer` with
   `answeredBy = 'chat'` on a confirm question returns `button_only`.
   `goal.session.update {status: 'completed'}` on a planner
   goal returns `complete_via_round`; replacing or retiring an open
   confirm card returns `human_decision_required`, and
   `neo.question.retire-when` leaves it open.
4. Goals A and B both have seq 1, and only B has seq 5. A's `ask` with
   verdict `met` returns `bad_measure` for `from: [5]` or `from: []`, and
   is accepted with `from: [1]`.
5. A `met` reading with a step open: `ask` and `complete` return
   `steps_open` and `wait` is accepted. After all settle and a confirmed
   yes, a step reopens and settles after the next round starts:
   `complete` without that settle returns `unmeasured_settle` (it wins
   over `met_needs_confirm`); citing it returns `met_needs_confirm`, as it
   does when the settle lands after the yes but before that round starts.
   Race, failed step todo with a saved worker, after a confirmed yes:
   continue first → `complete` returns `steps_open`, also when the worker
   then closes unsent; `complete` first → `goal_completed`, zero sends.
   The same race with no saved worker: continue first → `steps_open`;
   `complete` first → `goal_completed`, the todo unchanged and no worker
   started.
   Mid-round settle: settle 10 starts a round (cursor 10), settle 11
   lands while it runs; its met `ask` without 11 returns
   `unmeasured_settle`, with 11 is accepted; after the yes, `complete`
   citing it is accepted, so one ask suffices.
6. Met, confirmed: a round reads `met` and `ask` is accepted; Neo opens a
   yes/no card; a yes by its button reaches `goal.answer` through Neo's answer job and starts
   a round, whose `complete` citing that answer's seq is accepted.
7. A repeated `complete` on the same round returns `round_closed`, and a
   repeated report at the same revision writes no second settle event, so
   one settle never completes a goal twice.
8. After any accepted action the round's `measure` reads back unchanged,
   the next round's brief shows that round's `observed`, `verdict` and
   `from`, and the `complete` event's detail is `{roundId}`.
9. A migrated planner goal with no `doneTest` and its migration question:
   answering the migration question leaves `doneTest` empty; `step`
   returns `no_standard`; `ask` is accepted, `goal.answer` on that
   question sets `doneTest` to the answer with an `edit` event, and the
   next round may `step`.
10. Slow reading, no step open: `wait` without `until` returns
    `nothing_open`, with `until` 31 days ahead `bad_until`;
    `wait {until: now + 1 day}` is accepted and the goal stays in `wait` with no
    round started; a settle or answer before `until` starts a round at
    once; with nothing new, a round starts when the `goal.wake` job runs at
    `until`. A fourth timed wait with the same `observed` as the last
    three returns `wait_unchanged`. The wait record and the wake job are
    written together; a step that reopens without settling before `until`
    leaves the goal in step `wait` when the wake runs. Use a goal edit as
    the early event in a fixture with no step or question.
11. Isolated daemon, extending the goal step handoff journey: a goal with
    a planner, Neo's todo sink and a `doneTest`; a step settles `done` with
    a handoff stating the reading; the next round starts on its own, shows
    the settle's seq, reads `met` and asks citing it; the human answers
    yes on the card (the answer event shows `answeredBy = 'button'`); the
    next round's brief shows the yes and the asking round's `from` with the
    settle; it completes citing both, and the goal reads back `completed`
    with that reading on its last round.
