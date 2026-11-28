# Goals: one loop

Status: proposal. Design only; no code in this PR. Replaces the stall-recovery
proposal (#11939).

## Problem

A goal wake today asks the owner to "do one cycle". The prompts let a cycle
end with "nothing moved; waiting on X" (`goals/session-cycle.md`,
`neo/system/goal-cycle.md`), nothing records whether any work is in flight,
and a finished step does not reach the goal until the next hourly wake. So a
goal can wake every hour, recheck one blocker, and never start the step that
waits on nothing.

Goals are also part of Neo: `SessionGoalSchedules` reads Neo's todos, packs,
cards and proposal rules, so nothing but Neo can use a goal.

## The loop

A goal is a long-term aim, possibly vague. It is never given its steps; it
makes them one at a time, the same way for any kind of work:

```
plan → do → hand off → review → plan …
```

- **Plan.** The owner picks the next step and says what "done" means for it.
- **Do.** Whoever does the step first reads its brief, which is built at
  that moment, then works and checks the result against "done".
- **Hand off.** The doer ends the step with a handoff.
- **Review.** The owner reads the handoff against the aim and the present
  state, rewrites the summary and next steps, and plans again.

That is the whole mechanism. Goals knows nothing about the domain: code,
sales, travel and the human's calendar all run the same loop.

## Records

```sql
goals      -- existing neo_goals: aim, summary, next_steps, status, revision
goal_steps(id, goal_id, title, done_when, doer, doer_ref, status, note,
           outcome, handoff, revision, planned_at_revision,
           created_at, settled_at, reviewed_at)
```

A step is `open` or `settled`:

- `open` carries a short `note` from its doer (`working`, `waiting for the
  PR to merge`, `waiting for your answer`) for the UI. Goals reads only
  whether the doer says it is `working`.
- `settled` carries an `outcome` (`done`, `failed`, `dropped`) and a
  `handoff`: what was done, the evidence, what changed, what was learned,
  and what to do next. A step cannot settle without one.

## Where the loop is

The goal's place in the loop is a pure function of the goal and its
steps, recomputed after every write by a goal operation (start, report,
review, ask, answer, wait, update):

| Place | When | Who acts |
| --- | --- | --- |
| `review` | a settled step is not reviewed | the owner is woken to review it |
| `plan` | no step is `working`, fewer than three are open, and the owner has not said it waits | the owner is woken to plan |
| `wait` | a step is `working`, three are open, or the owner said it waits | no one; the next step report moves it |
| `human` | the owner asked the human, or went idle in `review` or `plan` without acting | the goal shows in the human's queue |

The first matching row wins, so a result is always reviewed before more is
planned. An open step that is waiting does not stop the goal: it plans its
next independent step, up to three open. Paused, completed and archived
goals are not in the loop.

A wake for `review` or `plan` ends with one of these:

- `goal.step.start {goalId, title, doneWhen, instruction, doer?}`;
- `goal.step.review {goalId, stepId, observedRevision, summary, nextSteps}`;
- `goal.ask {goalId, question}`, which puts the goal in `human`;
- `goal.wait {goalId, reason}`, only while a step is open: nothing
  independent can be planned until an open step moves. It holds the goal in
  `wait` until the next step report;
- `goal.session.update {goalId, status: completed}`.

`goal.step.start` is refused only for a goal that is not active, or with
three steps open (`goal_busy`). A step already working does not block it;
the owner is just not woken to plan while one works.

Goals records each wake it delivers (`goal_wakes(goal_id, place,
delivered_at, acted_at)`), and each of the five actions stamps `acted_at`
on the goal's open wake. The daemon sees the wake end when the owner's
session goes idle (`processing-state-manager.ts`). If the wake has no
`acted_at` then, the goal goes to `human` with "the owner did not act".
So no wake can end in "nothing moved", and nothing has to count idle wakes.
For a session-owned goal, Neo relays `human` to the human as for any goal,
and the answer comes back through `goal.answer`.

## Re-grounding

A step may start hours after it was planned, and anything may have changed
in between. `goal.step.brief {stepId}` is built from the current records
each time it is read:

- the aim, summary and next steps as they are now;
- the step and its done-when;
- the handoffs of the last settled steps, newest first;
- what changed since the step was planned: goal edits since
  `planned_at_revision`, and steps started or settled since.

The doer reads it before anything else. If the step no longer fits, it
settles `failed` with why, instead of doing it.

`goal.step.review` carries the goal revision the owner read. If the goal
changed after that, the review is refused with `goal_changed`, and the owner
reads again. A summary written from a stale view never overwrites a newer
one. The Space goals did the same (`claim-admission-gates.ts`).

## Who does a step

A doer is any registered provider, or the human. Goals asks it to start a
step and it reports back; that is the whole contract:

```ts
interface GoalDoer {
  id: string;
  start(step: GoalStepStart): { ref: string } | { reason: string };
}
// and the doer calls:
// goal.step.report {stepId, revision, working, note, outcome?, handoff?}
```

`revision` is the doer's own counter, and the report carries the step's
status as of that revision. A report at or below the stored revision is
ignored, so a repeat or a late report never moves a step back. An accepted
report that changes the goal's place enqueues a `goal-step-changed` job in
the same transaction. Its handler wakes the owner under a submission receipt
(`JobQueueRepository.commitSubmissionReceipt`) keyed by step and revision, so
a retried job wakes no one twice. The job is shared by every writer, so it
works whichever repository instance wrote.

**Neo** is the usual doer. `start` adds a todo to the goal's ask through
`neo.todo.add` with the brief in its instruction, so the ask's approval and
the pack checks apply unchanged (`requireAcceptedAsk`). A step is exactly
one todo, added with `after: []`; other todos Neo adds to the ask are not
steps, so no chain rules are needed.

Neo reports every change of that todo's working or settled status. The
private `insertTodo` and `writeTodo`, which every todo path goes through,
compare the status before and after. On a change they enqueue a report job
in the same transaction whose payload is the full report (revision, status,
outcome, handoff), so later writes cannot invalidate it; `revision` is a new
`neo_todos` counter bumped by every write. Neo's mapping is its own
business: `doing` and queued `todo` are `working`; `done`, `removed` and a
failure are settled; every other todo state is open and not working. Why a
todo waits, and what releases it, stay Neo's (`work-waits.md`, including
held todos whose condition or review time passes); goals only waits for the
next report. A stuck worker is Neo's to resolve, as today.

**The human** is a doer too: in the Goals UI they can start, report, review
and answer a goal through the same operations. Goals has one API; who may
call what is policy.

## What goes away

- The hourly work wake. The loop wakes the owner when there is something to
  review or plan, and only then. The daily review stays as it is.
- "Nothing moved; waiting on X" in both prompts.
- From #11939: the idle sweep with its reminder ladder, and the count of
  three ineffective runs. Every goal is always in one place with a named
  next actor, so there is nothing for them to catch.
- `SessionGoalSchedules`' reads of Neo. Goals emits a `goal-needs-human` job
  when a goal enters `human`; Neo's handler opens the card, because only Neo
  writes cards, and records the answer back with `goal.answer`. The ask link
  and all three of its checks in `goal.session.create` stay on Neo's side,
  unchanged: before any goal row exists, inside the write transaction, and
  in the catch path, which returns the specific ask rejection when the ask
  changed during a failed write and rethrows otherwise.

## Prompts

One owner prompt, `goals/loop.md`, for every owner, Neo included. It
replaces the work parts of `session-cycle.md` and `goal-cycle.md`; Neo's
mandate-change rules stay. It says: you are woken to review or to plan;
read the goal and the handoffs; end with one of the five actions.

One doer preamble, added to every step's instruction: read
`goal.step.brief` first; stop and report `failed` if the step no longer
fits; end with a handoff.

## Placement

Each operation is one superpipe pipeline; each decision (the place, start
admission, review admission) is a pure function over facts read first.

- `lib/goals/`: `goal_steps`, the operations, the pure decisions, the
  `GoalDoer` contract and the wake handlers. It imports nothing from
  `lib/neo`.
- `lib/neo/goal-doer.ts`: Neo's doer, its report job and the card handler.
- Packs: nothing new.

## Also from the overnight stall: old worker sessions

A Claude Desktop session whose `work_started_sessions` row predates
identity recording is refused every todo as a mismatch
(`recordedIdentity`, `work-operations.ts`).

| Started record | Transcript | Result |
| --- | --- | --- |
| complete | any | compare, as today |
| partial | any | compare the present fields; missing ones refuse with `incomplete recorded identity` |
| none | model and effort | use them with the adapter's fixed provider, then compare |
| none | missing | refuse with `identity_required: start a fresh worker` |

## Slices

1. `goal_steps`, `goal.step.start`, `goal.step.report`, `goal.step.brief`,
   and Neo as doer.
2. The place function, the wakes and the idle check, `goal.step.review`,
   `goal.ask`, `goal.wait`, `goal_wakes`; `goals/loop.md` and the doer preamble; the hourly work wake
   removed. Its migration makes steps for open todos on goal asks and marks
   settled ones reviewed.
3. `SessionGoalSchedules` stops reading Neo; the card handler. The Goals UI
   shows each goal's place and steps and uses the same operations.
4. `recordedIdentity` per its table.

## Done when

- A goal is always in one of four places, and the UI shows which.
- A wake for `review` or `plan` ends in one of five actions, or the goal is
  in the human's queue.
- A step that starts after the goal changed gets a brief that says so; a
  review from an older revision is refused.
- A waiting step does not stop the goal from planning its next one.
- `lib/goals` imports nothing from Neo.
