# Goals own their work

Status: proposal. Design only; no code in this PR. This document replaces the
stall-recovery proposal (#11939); its three parts are folded in below.

## Problem

A goal wake today is a message to the goal's owner session asking it to do one
cycle (`SessionGoalSchedules.message`). Nothing records whether the goal has
work in progress, and a finished or stuck todo does not reach the goal until
its next scheduled wake. The wake prompts allow a cycle to end with "nothing
moved; waiting on X" (`goals/session-cycle.md`, `neo/system/goal-cycle.md`).
So a goal can wake every hour, recheck one blocker, and never start a next
step that waits on nothing. Nothing tells Neo either.

The older Space goals had the missing pieces. Each check-in created a task,
the goal kept an active-task pointer, and a finished task left an outcome
notification that the owner had to resolve. They also showed what to avoid.
A task waiting for human approval still counted as active, so later
check-ins were skipped and only logged. Pending outcomes waited for an owner
agent, and nothing escalated when no one resolved them.

The fix is a state machine. Every active goal and every goal item is always
in one named state, each state names the event that leaves it, and the
daemon, not the model, applies the transitions. There is no catch-all: no
idle sweep, no "N runs without effect" counter, no reminder ladder. A case
the tables do not name is a bug in the tables.

## Item states

A goal's work is the todos on its asks (`neo_todos.ask_id` →
`neo_asks.goal_id`), found as `goal.facts` finds them today. A chain of todos
linked by `after` is one item; its state is the state of its first unfinished
step. Each item is in exactly one state, a pure function of its todo
(`goalWorkState(todo)`):

| Item state | Todo | Left by |
| --- | --- | --- |
| `running` | `doing`, or `todo` (queued for the runner) | the todo leaving that state |
| `waiting_daemon` | `blocked` on `check` | the runner's check pass or failure |
| | `blocked` on `stalled` | worker activity or the runner's rescue |
| | `blocked` on `held` with `until` | the condition met (`work-waits.md`) |
| | `blocked` on `held` with `reviewAt` | that time reached |
| `waiting_human` | `blocked` on `question` or `needs-human`, or `held` with `decision` | the human's answer |
| `needs_neo` | `blocked` on `worker` or `environment` | Neo continuing, redispatching, holding or removing it |
| `settled` | `done`, `removed`, or `blocked` on `failure` (outcome `failed`) | `neo.todo.continue`, or a check edit that reopens it |

Every hold has a release condition or a review time (`work-waits.md`), so
`held` always lands in one of the rows above.

Every transition is a write through the repository's private `writeTodo`,
the one write every path goes through (`updateTodo`, `commitState` and
`recompute` used by the runner's sweep and by `neo.todo.remove`, claims,
question effects and card rewrites). `writeTodo` compares the item state
before and after with the same pure function. When it changes, it enqueues
a `goal-item-changed` job `{todoId, revision}` on the shared job queue in the
same transaction, so the write and the job commit or roll back together.
`revision` is a new integer column on `neo_todos`, incremented by every
`writeTodo`; it identifies the occurrence. When the write settles a todo it
also stamps `finished_at`, which today is missing for `neo.todo.remove` and
failure settles.

The handler does nothing for a todo with no goal, or whose `revision` has
moved on (a later job covers the later change). Otherwise it recomputes the
goal state and delivers the wake that state calls for under the existing
submission receipt (`JobQueueRepository.commitSubmissionReceipt`), keyed
`goal-item:<todoId>:<revision>`. The receipt and the queued wake commit in
one transaction, so a retried job sends nothing. Several repository
instances share one database, so a job, not an in-memory listener, is what
reaches the goal whichever instance wrote.

## Goal states

These apply to goals with status `active`; a paused, completed or archived
goal is not woken and starts nothing. A goal's state is a pure function of
the goal and its items (`goalState(facts)`), recomputed whenever a fact it
reads changes: an item transition, `goal.session.update`, a card answer, or
an ask settling. The first matching row wins.

| Goal state | When | What happens | Left by |
| --- | --- | --- | --- |
| `awaiting_mandate` | no open accepted ask, and one ask waits on its proposal card | nothing is woken; the card is the human's | the human's answer |
| `no_mandate` | no open accepted ask, and no proposal waits | the goal is paused; one card asks the human to approve a new ask or stop the goal | the human's answer |
| `needs_owner` | an item is `settled` and unreviewed, or `needs_neo` | the owner is woken with its settled items; Neo is woken with the `needs_neo` items | each listed item acted on (below) |
| `needs_direction` | no next steps, no unsettled item | one card asks the human for direction or to stop the goal | the human's answer, or `goal.session.update` setting next steps |
| `owner_stalled` | the owner's session went idle after a `can_start` wake and the goal is still `can_start` | Neo is woken for a session-owned goal; for a Neo-owned goal, one card shows the human the next steps | an item becoming `running`, or the human's answer |
| `can_start` | next steps, no `running` item, fewer than three unsettled items | the owner is woken to start one | an item becoming `running`, or the owner going idle without one (`owner_stalled`) |
| `running` | at least one `running` item | no work wake; the item's own transitions bring reports | no item `running` |
| `busy` | next steps, no `running` item, three unsettled items all waiting | no work wake | any item transition |

An accepted ask is one opened from the human's own message, or whose
proposal was answered yes. An ask the daemon opened for a review card
(`reviewAsk`, no origin message, no proposal) is not one. The cards in
`no_mandate` and `needs_direction` go through the existing review card path
(`SessionGoalSchedules.reviewAsk` and `openHumanCard`), one per entry into
the state.

## Owner wakes

Work wakes are delivered only on entering `can_start` or `needs_owner`, from
the transition jobs above, and on goal creation or `goal.session.update`
when the new state is one of those. The hourly work schedule is removed. The
daily review schedule stays as it is: a review is a different job from work.

A `can_start` wake must end with an item `running`. The daemon sees the
end: the owner's session returns to idle (`processing-state-manager.ts`).
If the goal is still `can_start` then, it enters `owner_stalled`, once per
wake. The owner starts an item with `goal.work.start`:

```
goal.work.start {goalId, title, instruction, check, target?, hold?}
```

It adds a todo to the goal's newest open accepted ask with `after: []`,
through the existing `neo.todo.add` path, so its checks run unchanged.
`check` is required, as in `neo.todo.add`; adding to an accepted ask needs
no new human yes (`requireAcceptedAsk`). `target` defaults to the owner.
`hold` takes the release conditions of `neo.todo.hold` (`until`, `reviewAt`
or `decision`), applied by the daemon, so a session-owned goal, which cannot
call the Neo-only `neo.todo.hold`, can still start a step that waits. It
enters `waiting_daemon` or `waiting_human`, instead of becoming a sentence
in the journal.

Starting is refused, with the state as the reason, when the goal is not in
`can_start` or `needs_owner`: `goal_no_ask`, `goal_running` (start without
`hold` while an item runs) or `goal_busy` (three unsettled items). Any
`goal.journal.append` that is not a review is refused with `goal_idle: start
a next step with goal.work.start` while the goal is in `can_start`. A review
is an append whose `runId` is one the daemon delivered in a review wake for
this goal (`goal-review:<schedule>:<nextRunAt>:<cursor>`); the daemon records
each when it delivers the wake and accepts each once.

A `needs_owner` wake lists each item and what ends it:

- `settled`, to the goal's owner: `goal.work.review {goalId, workId,
  summary?, nextSteps?}` writes its `goal_work_reviews(work_id PRIMARY KEY,
  reviewed_at)` row. An item is unreviewed when it has no row and its own
  ask is open; items on a closed ask are decided by the close. When an
  item's outcome changes, its row is deleted.
- `needs_neo`, to Neo whoever owns the goal, because `neo.todo.continue`,
  `neo.todo.remove` and `neo.todo.hold` are Neo-only: continue,
  `neo.todo.redispatch`, hold with a release condition, or remove.

Each of those writes is an item transition, so it recomputes the goal
state. 24 hours after a goal enters `needs_owner`, if it is still there, one
card on the goal's ask shows the human the items, through the same review
card path. That card is the state's own human step at a fixed time, not a
retry; a later entry into the state starts a new 24 hours.

## Starting and reopening work

While an item is `running`, `goal.work.start` without `hold` is refused.
Waiting items do not count, so the goal starts its next independent step
while the human has not answered. An open item keeps every path back to
`running` it has today (a continue to its worker, a released hold, a rescue,
an answered question, an edit of its `after`), so two items can run after a
wait ends. The cap of three unsettled items bounds that.

Both checks are one pure function in Neo core, run in the todo admission
gate for every ask with a `goal_id`, on every path that adds an item or
reopens a settled one: `neo.todo.add`, `neo.todo.continue` on a settled
todo, and `neo.todo.edit` when a new check reopens a `done` todo
(`neo-todo-mutation-planning.ts`). The gate sits in the shared planning step
that moves a settled todo back to open. A todo added with `after` on an open
item of the same goal joins that item's chain and is not checked.

## What Neo is told

Neo learns about goal work only from these transitions: `needs_neo` items,
reviews from goals it owns, and a session-owned goal's
`session.clone.return` when a step needs the human, a new account, a channel
or money, as today. No Neo-wide "nothing is running" wake is needed. Every
active goal is in a state whose exit is named above, and todos outside goals
keep their own exits (held todos release on their condition or review time,
`work-waits.md`).

## Workers whose identity was never recorded

A Claude Desktop session whose `work_started_sessions` row predates identity
recording has no provider, model or effort, so every todo send to it is
refused as a mismatch (`recordedIdentity`, `work-operations.ts`). Each case
has one answer:

| Started record | Transcript | Result |
| --- | --- | --- |
| complete | any | compare it with the request, as today |
| some fields | any | compare the present fields; never fill gaps from the transcript; missing fields refuse with `incomplete recorded identity` |
| none | model and effort present | use them, with the adapter's fixed provider (`anthropic` for `claude-desktop`), and compare |
| none | model or effort missing | refuse with `identity_required: no recorded identity for <adapter>:<session>; start a fresh worker` |

A field that differs keeps today's `does not run provider …` refusal. The
observed identity is not written back to `work_started_sessions`.

## Placement and code shape

Each business path is one superpipe pipeline (ADR 0004). Each decision is a
pure function over facts read before it: no database, clock or send inside.
Effects sit at the pipeline's edges.

- `lib/goals/goal-work.ts` (goals subsystem): the `GoalWorkPort` type and the
  pure `goalState`, `decideWorkStart` and `decideJournalAppend`. Nothing
  here imports `lib/neo` or storage.
- `lib/goals/session-goal-operations.ts`: `goal.work.start` and
  `goal.work.review` as pipelines, and the journal refusal as a step in
  `goal.journal.append`.
- `lib/neo/goal-work-port.ts` (Neo core): the port's implementation, with
  the pure `goalWorkState(todo)`. Core knows asks and todos; it never
  branches on a pack id.
- `storage/repositories/neo-ask-todo-repository.ts`: `writeTodo` runs the
  state comparison, bumps `revision`, stamps `finished_at` and enqueues the
  job. The handler lives in `lib/job-handlers/` and calls into `lib/goals`.
- `lib/drivers/work-operations.ts`: `recordedIdentity` per its table.
- Packs: nothing new. A step's `check` is a pack check, validated by the
  existing pack hooks; pack status lines reach `lines` through them.
- Wiring: the port is built in `rpc-handlers/family-operations/goals.ts`
  from the `NeoAskTodoRepository` Neo's service already uses.

The port:

```ts
interface GoalWorkPort {
  start(goal: SessionGoal, step: GoalStep): { workId: string } | { reason: string };
  items(goalId: string): GoalItem[]; // id, item state, outcome, revision
  lines(goalId: string): string[]; // goal.facts' Ask, Todo, Pack and Answer lines
  askProblem(askId: string, owner: string): string | null;
  linkAsk(askId: string, goalId: string, owner: string): boolean;
  openReviewCard(goal: SessionGoal, card: GoalCard): string;
  reviewCard(questionId: string): GoalCardState | null;
  inFlight(goalId: string): string[];
  inTransaction<T>(work: () => T): T;
}
```

`lines` renders today's `goal.facts` lines in Neo core, so facts output does
not change. `askProblem` replaces `goalAskProblem` at all three calls in
`goal.session.create`: before any goal row exists, inside `linkAsk` in the
write transaction, and in the catch path after a failed write, with the same
rejection text. `openReviewCard` and `reviewCard` replace `reviewAsk`,
`openHumanCard`, `choiceCard`, `getQuestion` and `isHumanWorkDecision`.

## Prompts

- `goals/session-cycle.md` and `neo/system/goal-cycle.md` drop "When nothing
  can advance, record 'nothing moved; waiting on X'". The wake names the
  goal state and its items; the prompt says to end a `can_start` wake with
  `goal.work.start`, and a `needs_owner` wake by acting on each listed item.
- `goal-cycle.md` keeps "every new ask is a proposal", and adds that a step
  inside an accepted ask is started with `goal.work.start` without a new yes.

## Not in this design

Review-bot round trips on chained PRs, and deploying to the Mac mini along
with the laptop, were also seen overnight. They are separate changes.

## Slices

1. The port with `lines` and `items` and its Neo implementation;
   `goal.facts` reads through it. Facts stay the same.
2. Item and goal states, `goal.work.start`, the start and reopen gate, the
   journal refusal, and the prompt lines.
3. `revision`, the `goal-item-changed` job and the wakes; `goal.work.review`;
   the `no_mandate`, `needs_direction`, `owner_stalled` and 24-hour cards;
   the hourly work
   schedule removed. Its migration sets a missing `finished_at` from
   `updated_at` and writes a review row for every already settled todo, so
   old work opens no cards on deploy.
4. The rest of `SessionGoalSchedules`' Neo use behind the port (`askProblem`,
   `linkAsk`, `openReviewCard`, `reviewCard`, `inFlight`, `inTransaction`).
5. `recordedIdentity` per its table.

## Done when

- Every active goal is in one state from the table, and `goal.facts` shows it.
- A goal in `can_start` has a running item by the end of its wake; a journal
  "nothing moved" there is refused.
- While one item waits on the human, the goal starts its next independent
  step.
- An item changing state wakes the owner or Neo within one minute, once per
  change.
- A pre-identity Claude Desktop session with model and effort in its
  transcript receives matching todo work.
