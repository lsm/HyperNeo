# Goals: one loop

Status: proposal. Design only; no code in this PR. Replaces the stall-recovery
proposal (#11939).

## Problem

A goal wake today asks the goal's owner, Neo or one long-lived goal
session, to "do one cycle". The prompts let a cycle end with "nothing moved;
waiting on X" (`goals/session-cycle.md`, `neo/system/goal-cycle.md`),
nothing records whether work is in flight, and a finished step does not
reach the goal until the next hourly wake. A long-lived goal session keeps
its old picture of the situation and rechecks the same blocker every hour.
A Neo-owned goal costs Neo's own attention, so ten goals would leave Neo no
time for anything else.

Goals are also part of Neo: `SessionGoalSchedules` reads Neo's todos, packs,
cards and proposal rules, so nothing but Neo can use a goal.

## The loop

A goal is a long-term aim, possibly vague. It is never given its steps. It
runs in rounds, and each round is a fresh session that:

1. reads the aim, the summary, what the last rounds did and found, and the
   current state;
2. decides what next step brings the goal closest to the aim at the least
   cost;
3. hands that step to the goal's sink, or asks the human, or waits, or
   declares the goal complete.

The step itself is done elsewhere. Goals only thinks and hands off. It
knows nothing about the domain: code, sales, travel and the human's
calendar run the same loop.

A fresh session per round, not one long-lived owner: each round must look
at the present state anyway, since anything may have changed since the
last one, and a long-lived session drifts on its old picture. The memory
lives in the records instead, so a round costs only a short read, and no
session is kept open between rounds.

## Records

`neo_goals` keeps the aim (title, description, done-test, metrics), the
summary and the status, and gains `planner` (provider, model, effort for
round sessions) and `sink`. Its existing `revision`, bumped on every
update, is the revision rounds observe. Four tables are new:

```sql
goal_rounds(id, goal_id, number, session_id, started_at, ended_at,
            observed_revision, event_cursor, outcome, note)
goal_steps(id, goal_id, round_id, title, done_when, instruction, sink_ref,
           status, working, note, outcome, handoff, report_revision,
           created_at, settled_at)
goal_events(goal_id, seq, at, kind, by, detail)  -- edits, answers, settles
goal_questions(id, goal_id, text, asked_at, answered_at, answer)
```

- A round's `note` is what it saw, what it decided and why. `outcome` is
  `step`, `ask`, `wait`, `complete` or `none`.
- A step is `open` or `settled`. While open, its sink reports `working`
  (true or false) and a short `note` for the UI (`waiting for the venue to
  confirm`, `waiting for the review`). When settled, it has an `outcome` (`done`, `failed`, `dropped`)
  and a `handoff`: what was done, the evidence, what changed, what was
  learned, what to do next. It cannot settle without one.
- `goal_events` records every goal edit, human answer, approval and step
  settle, in order, so a round can see what changed since the last one. A
  settle event carries the step id, outcome and handoff, so a step that
  settles and then reopens before the next brief still shows up in it.
- `goal_questions` holds everything waiting on the human: a round's
  `goal.round.ask`, a round that ended without an action, a round session
  that could not start, a step its sink refused, and a migrated goal with no
  open ask. Answering one (`goal.answer`) stamps it and writes a goal event.

## Where a goal is

A pure function of the records, recomputed after every write to them. The
first matching row wins:

| Place | When | What happens |
| --- | --- | --- |
| `human` | a `goal_questions` row is unanswered | the goal is in the human's queue; nothing else runs |
| `thinking` | a round is running | nothing else starts |
| `think` | a goal event (a settle included) has a `seq` above the last round's `event_cursor`, or no step is open | a round starts |
| `wait` | otherwise: steps are open and nothing is new since the last round | nothing runs; the next settle or event moves it |

Only active goals are placed; paused, completed and archived goals run no
rounds. That is the whole state machine. There is one wake rule: whenever
a goal is in `think`, the daemon starts its round. There is no schedule,
no idle sweep and no counter.

## A round

Starting a round writes the `goal_rounds` row and a `goal-round-start` job
in one transaction; the job starts the session idempotently by round id.
The row's `event_cursor` is the goal's highest event `seq` read in that
same transaction. "Since a round began" always means events with a `seq`
above its cursor, never a timestamp, so the place and the brief agree.
The session runs with the planner settings, the round prompt and the brief.
It calls operations as `goal_round`, a role held only by the session of an
open round, and may act only on its own round.

**The brief** is built when the round starts:

- the aim, and the summary as it stands;
- the last N rounds in full (their notes, and the handoffs of the steps
  they started), newest first; N defaults to 10;
- the open steps, with their notes;
- the settle events since the previous round began, with their handoffs,
  whichever round started the step;
- the goal events since the previous round began.

Rounds older than the last N reach the brief only through the summary.

**The round ends** with exactly one action, and every action carries the
round's `note`, the rewritten `summary` and the goal revision it read:

- `goal.round.step {steps: [{title, doneWhen, instruction}]}`: hands one or
  more steps to the sink, as long as no more than three are then open;
- `goal.round.ask {question}`: puts the goal in `human`;
- `goal.round.wait {reason}`: only while a step is open; nothing new can be
  started until one settles;
- `goal.round.complete {evidence}`: the aim is met.

The rewritten summary folds in any round that falls out of the last N, so
the brief stays short however long the goal runs. If the goal changed after
the revision the round read, the action is refused with `goal_changed`; the
round reads the brief again and decides again.

When the session ends (it goes idle, `processing-state-manager.ts`), the
daemon closes the round and stops the session. A round that ended without
an action has outcome `none`, and the goal goes to `human` with "round N
ended without a decision" written to `goal_questions`. A session that cannot
be started does the same, with the error. Both are answered like any
question, so neither can loop. So no round can end in "nothing moved".

## Sinks

A sink is where steps go. It is chosen when the goal is created, and goals
talks to it through one contract:

```ts
interface GoalSink {
  id: string;
  submit(step: GoalStepSubmit):
    | { ref: string }      // taken
    | { held: string }     // not yet: the sink will submit or refuse later
    | { reason: string };  // refused
}
// the sink reports back with:
// goal.step.report {stepId, revision, working, note, outcome?, handoff?}
```

Handing a step over writes the `goal_steps` row and a `goal-step-submit`
job in one transaction, and the open-step count is checked inside that
transaction, so two rounds cannot open a fourth step. The job calls
`submit` idempotently by step id; the sink stores the step id with its own
record and returns the same ref on a retry. An accepted step stores the
ref. A refusal settles the step `failed` with the reason as its handoff and,
in the same transaction, writes a `goal_questions` row naming the step and
the reason; since `human` comes first, no round starts until the human
answers, so instant refusals cannot loop. Each refused step writes its own
question. A hold leaves the step open and not
working, with the hold as its note, so the next round can `wait` on it; the
sink owns the hold's exit and later re-runs the submit or reports the step
settled. Reports carry the sink's own
revision and the full status at that revision; a report at or below the
stored revision is ignored, so a late or repeated report never moves a step
back. A newer report always sets the step's status, even on a settled step:
a failed todo that Neo continues reopens the step (outcome and handoff
cleared on the row; the earlier settle event stays), and a failed todo
whose check later passes settles it again as `done` with a new handoff and a
new settle event. The sink's report is the truth about its own work, so a
reopen is never refused; a reopened step counts toward the cap of three, and
while more than three are open, `goal.round.step` is refused until enough
settle.

Who picks the step up, and how, is the sink's business:

- **Neo's todo sink.** When Neo creates a goal it opens the goal's ask, as
  today. Each step becomes one todo on that ask (`after: []`), whose
  instruction is the step plus the step preamble, through `neo.todo.add`,
  so the ask's approval and the pack checks apply (`requireAcceptedAsk`).
  While the ask's proposal is unanswered, submit holds the step; when the
  human answers yes, Neo's answer path re-runs the submit jobs of that
  ask's held steps, and a no settles them `failed`. `neo.todo.add` needs a
  target with an instruction, so the sink's settings hold a start target
  (adapter, place, model) that Neo sets when it creates the goal; every
  step's todo is added with it. Every todo also needs a pack check, so each
  step's todo carries a new core check, `core.goal_step {stepId,
  doneWhen}`: its done-when sentence is the step's own `doneWhen`. It is
  met only by an explicit success: the worker ends with
  `goal.step.handoff {stepId, outcome, handoff}`, which stores the handoff
  on the step without settling it, and the check passes when that filed
  outcome is `done`. A driver's reply, an empty or incomplete turn, or a
  blocked report files nothing, so the check stays unmet and the todo
  takes Neo's existing failure and blocked paths; a filed `failed` fails
  the todo. The settle report then carries the filed handoff. When a todo
  fails or is removed with no handoff filed, the sink writes one from the
  todo itself: its state, its `reason` and `blockedReason`, and its report
  if any, so every settle still has a handoff. The queue
  starts only todos whose check pack has a `workerTarget`
  (`todo-runner.ts`; today only the coding pack has one). The hook may now
  return `none`, which the queue treats exactly as a missing hook; the
  core pack's hook keeps the todo's start target for `goal_step` and
  returns `none` for every other core check, so existing `evidence` and
  `human_confirmed` todos are dispatched as today. The daemon's queue then
  starts the step's todo like any eligible one, so no Neo turn is
  needed. Neo's
  `insertTodo` and `writeTodo`, which every todo path goes through, enqueue a
  report job with the full snapshot whenever the todo's working or settled
  status changes, keyed by a new `neo_todos.revision`. `doing` and queued
  `todo` are working; `done`, `removed` and a failure settle the step; every
  other todo state is open and not working, and its exit is Neo's
  (`work-waits.md`). Other todos Neo adds to the ask are not steps.
- **Other sinks.** A GitHub issue or Jira sink opens an issue per step and
  settles it when the issue closes, with the closing comment as the
  handoff. These are not part of this change; the contract is what lets
  them exist.

## The human

The human creates a goal by telling Neo; Neo calls `goal.session.create`
with the aim, the planner settings, its todo sink and the approval the human
gave. From then on the goal runs itself. Neo is a user of goals, never their
owner, so goals cost Neo nothing between steps.

The Goals UI reads and edits goals through the same operations: aim, summary,
pause, stop, and answers. Every `goal_questions` row is written with a
`goal-needs-human` job in the same transaction; Neo's handler opens one
card per question, because only Neo writes cards, and writes the answer
back with `goal.answer`, which records a goal event. The goal stays in
`human` while any question is unanswered, and each already has its card;
the last answer moves it to `think`.

## Prompts

Both prompts are generic: they never mention code, pull requests or any
other domain. What a step involves comes only from the goal's own aim and
the steps the rounds write.

`goals/round.md`, the round session's prompt:

> You are one round of a long-running goal. You did not run the earlier
> rounds; everything they did is in the brief below. Read the aim, the
> summary, the recent rounds and their handoffs, the open steps, and what
> changed since the last round. Then decide the one move that brings the
> goal closest to its aim at the least cost, given where things stand now.
> End with exactly one action: hand off the next steps, ask the human,
> wait for an open step, or complete the goal. Write your note (what you
> saw, what you decided, why) and rewrite the summary so it still holds
> everything older than the recent rounds. If an action is refused because
> the goal changed, read the brief again and decide again.

## The step preamble

Every step's instruction starts with: read `goal.step.brief {stepId}` first,
and end with `goal.step.handoff`.
It is built when read, so a step that starts hours after it was planned
sees the present: the aim, the summary, the step and its done-when, and
the goal events and settled steps since the step was created. If the step
no longer fits, file a `failed` handoff saying why.

## What goes away

- The hourly work wake and the daily review schedule, with its no-effect
  count, pause and card: a round is the review, and a round that decides
  nothing goes to the human at once.
- Neo-owned goals and long-lived goal sessions. Existing goals are migrated:
  the planner settings and the sink's start target come from the old
  owner's adapter and model, and the sink is Neo's todo sink on the goal's
  open ask. A goal with no open ask gets a
  `goal_questions` row instead ("this goal has no open ask for its steps:
  approve a new one or stop the goal"), so it waits in `human` rather than
  sending steps that would be refused.
- The goal journal. Rounds and steps replace it: `goal.journal.append`,
  `goal.facts`, `works_note`, `works_note_through`, `facts_lines`,
  and `next_steps` stop being written, and the operations go.
  `goal_journal` rows stay as read-only history; migration folds each
  goal's journal and works note into its first summary, so nothing is
  recorded twice afterwards.
- "Nothing moved; waiting on X" in both prompts. `goals/round.md` above
  replaces the work parts of `session-cycle.md` and `goal-cycle.md`; Neo's
  mandate-change rules stay.
- From #11939: the idle sweep, its reminder ladder and the count of three
  ineffective runs.
- `SessionGoalSchedules`' reads of Neo. The ask link and all three of its
  checks in `goal.session.create` stay on Neo's side, unchanged: before any
  goal row exists, inside the write transaction, and in the catch path,
  which returns the specific ask rejection and rethrows otherwise.

## Placement

Every operation and job is one exported superpipe pipeline named after it,
so the system map lists each one with its stages. Every decision is a pure
function over facts read in an earlier stage: no database, clock or send
inside it. Writes and enqueues sit in the last stage, in one transaction.

| Pipeline | Reads | Decides (pure) | Writes |
| --- | --- | --- | --- |
| `goal.session.create` | the request, the approval | `admitGoal` | goal, `goal_events`, place |
| `goal.round.step` / `ask` / `wait` / `complete` | goal, round, open steps | `admitRoundAction` (revision, open-step cap, wait needs an open step) | round outcome, note, summary, steps and their submit jobs; for `ask`, a question and its `goal-needs-human` job |
| `goal.step.handoff` | step | `admitHandoff` (step open, outcome `done` or `failed`, handoff present) | the filed outcome and handoff on the step |
| `goal.step.report` | step | `admitReport` (revision order, handoff on settle) | step; a settle event on each settle |
| `goal.answer` | goal, the question | `admitAnswer` (open, belongs to the goal) | the question stamped with its answer, `goal_events` |
| `goal.session.update` | goal | `admitEdit` | goal, `goal_events` |
| `goal.step.brief`, `goal.round.brief` | goal, rounds, steps, events | `buildBrief` | nothing |
| `goal-place` (after every write above) | goal, rounds, steps, events, questions | `placeOf` | place; a `goal-round-start` job on entering `think` |
| `goal-round-start` job | round | `roundSession` (planner settings, prompt, brief) | session started, round linked; on a start failure, the round closed with a question and its job |
| `goal-round-end` (round session idle) | round | `closeRound` | round closed, session stopped; for `none`, a question and its job |
| `goal-step-submit` job | step, sink | none | the sink's `submit`: accepted stores the ref; held keeps the step open, not working, with the note; refused settles it `failed` with a settle event, a question and its job |

- `lib/goals/`: the records, the place function, the round runner, the
  operations, the `GoalSink` contract and the job handlers. It imports
  nothing from `lib/neo`.
- `lib/neo/goal-sink.ts`: Neo's todo sink, its report job and the card
  handler.
- Packs: nothing new. The core pack gains the `goal_step` check and a
  `workerTarget` that acts only on it.

## Slices

1. `goal_steps`, the sink contract, `goal.step.report`, `goal.step.brief`,
   and Neo's todo sink with its report job.
2. `goal_rounds`, `goal_events`, the place function, the round runner and
   its four actions, the brief, and `goals/round.md`.
3. `human`: `goal-needs-human`, Neo's card handler and `goal.answer`; the
   Goals UI shows each goal's place, rounds and steps.
4. The migration of existing goals; the hourly and daily schedules,
   `SessionGoalSchedules`' Neo reads and the journal writers removed.

## Done when

- Every active goal is in one of four places, and the UI shows which.
- A goal in `think` has a round running within a minute, and every round
  ends in one of four actions or puts the goal in the human's queue.
- A round's brief holds the summary, the last N rounds in full and every
  goal event since the previous round.
- A step that starts after the goal changed reads a brief that says so.
- Neo spends no turns on a goal between steps, and `lib/goals` imports
  nothing from Neo.
