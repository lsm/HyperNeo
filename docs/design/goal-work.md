# Goals own their work

Status: proposal. Design only; no code in this PR.

## Problem

A goal wake today is a message to the goal's owner session asking it to do one
cycle (`SessionGoalSchedules.message`). Nothing records whether the goal has
work in progress, and a finished or stuck todo does not reach the goal until
its next scheduled wake. The wake prompt allows a cycle to end with "nothing
moved; waiting on X" (`goals/session-cycle.md`). So a goal can wake every hour,
recheck one blocker, and never start a next step that waits on nothing.

The older Space goals had the missing pieces. Each check-in created a task,
the goal kept an active-task pointer, and a finished task left an outcome
notification that the owner had to resolve. They also showed what to avoid.
A task waiting for human approval still counted as active, so later
check-ins were skipped and only logged. Pending outcomes waited for an owner
agent, and nothing escalated when no one resolved them.

This design moves those pieces onto session goals and Neo todos, without the
two flaws.

## Shape

`lib/goals` gets one narrow port for goal work:

```ts
interface GoalWorkPort {
  start(
    goal: SessionGoal,
    step: { title: string; instruction: string; check: TodoCheck; target?: string; hold?: Hold },
  ): { workId: string } | { reason: string };
  state(workId: string): GoalWorkState; // running | waiting_human | waiting | settled + outcome
  lines(goalId: string): string[]; // goal.facts' ask, todo, pack and answer lines
}
```

`lines` returns the `Ask …`, `Todo …`, `Pack …` and `Answer …` lines (answered
questions on the goal's asks) that `goal.facts` prints today, in the same order and format. Neo core renders them, because
they need raw todo state and the packs' status lines, which `lib/goals` must
not see. So `goal.facts` output does not change, and `lib/goals` stops
importing `NeoPack`.

Slices 1 to 3 use the port for goal work only. `SessionGoalSchedules` also
uses `NeoAskTodoRepository` and Neo helpers for linking asks, review cards,
transactions, in-flight review context and answered-question lines. Slice 4
moves those behind the same port, so `lib/goals` imports nothing from
`lib/neo` or Neo storage:

- `askProblem(askId, owner)` replaces `goalAskProblem` at all three of its
  calls, with the same rejection text: the early check in
  `goal.session.create` before any goal row exists, the recheck inside
  `linkAsk` in its write transaction, and the check in its catch path. When
  the write fails after a new owner session was released, that check
  returns the specific ask rejection if the ask changed, and rethrows
  otherwise.
- `linkAsk(askId, goalId, owner)` replaces `linkAskGoal`. It runs
  `askProblem` again and links in the caller's transaction, as today.
- `openReviewCard(goal, card)` replaces `reviewAsk`, `openHumanCard` and
  `choiceCard`. Neo core picks or opens the goal's review ask, as today.
- `reviewCard(questionId)` follows `replacedBy` to the live card, replacing
  `getQuestion` and `isHumanWorkDecision`.
- `inFlight(goalId)` returns the in-flight todo lines for review context.
- `inTransaction(work)` runs goal writes and Neo writes in one transaction.

The goals wiring then builds the port from the one `NeoAskTodoRepository`
Neo's service already uses, instead of constructing its own.

The Neo todo system implements it:

- `start` adds a todo to the goal's newest open, accepted ask
  (`neo_asks.goal_id`; a goal can have several, `listGoalAsks`). Accepted
  means opened from the human's own message, or its proposal answered yes.
  An ask still waiting for that yes, or one the daemon opened for a review
  card (`reviewAsk`, no origin message, no proposal), is skipped. The step's
  `check` is the pack completion check `neo.todo.add` already requires. Adding a todo to an accepted ask
  needs no new human yes (`requireAcceptedAsk` in `todo-add-operation.ts`), so
  goal work stays inside the mandate the human approved. Work outside the
  mandate's "Do alone" still needs a new ask and the human's yes, as it does
  today.
- `state` maps todo state:
  - `doing` and startable `todo` are `running`.
  - `blocked` on `question` or `needs-human`, and decision holds, are
    `waiting_human`.
  - `blocked` on `failure` is `settled` with outcome `failed`.
  - `blocked` on `stalled` is `waiting`: the runner reopens it on worker
    activity or rescue, so it keeps its place.
  - Other holds and blocks are `waiting`.
  - `done` is `settled` with outcome `done`, and `removed` with `removed`.
- A settle is delivered as a job, not a listener. Several
  `NeoAskTodoRepository` instances share one database (the goals wiring
  builds its own, apart from Neo's service and runner), so a listener on
  one instance would miss writes on another. The repository's private
  `writeTodo`, the one write every path goes through (`updateTodo`,
  `commitState` and `recompute` used by the runner's sweep and by
  `neo.todo.remove`, claims, question effects and card rewrites), enqueues
  a `neo-todo-settled` job `{todoId, finishedAt}` on the shared job queue,
  in the same transaction as the write, whenever it moves a todo into a
  settled state. The write and the job commit or roll back together.
  `finishedAt` is the settlement's identity: every settle sets a new one.
- The goals handler reads the todo through `state()`. It does nothing when
  the todo has no goal, is no longer settled, already has a review row, or
  has a `finished_at` other than the job's, so a late job for an earlier
  settlement never wakes for a later one. Otherwise it queues the owner
  wake under the existing submission receipt
  (`JobQueueRepository.commitSubmissionReceipt`), keyed
  `goal-work-settled:<todoId>:<finishedAt>`. The receipt and the queued
  wake commit in one transaction, so a retried job finds the receipt and
  sends nothing, even before the owner reviews. Nothing polls.

A goal's work is the todos on its asks, found as `goal.facts` finds them today
(`neo_todos.ask_id` → `neo_asks.goal_id`). Nothing copies that membership.
Whether an item is settled, and its outcome, come from the todo through
`state()`. The only new record is the owner's review:

```sql
goal_work_reviews(work_id PRIMARY KEY, reviewed_at)
```

A settled item is unreviewed when it has no review row and its own ask is
still open. The goal is found through
the todo (`work_id` → `neo_todos.ask_id` → `neo_asks.goal_id`), so the table
does not store it. The settle time is the todo's `finished_at`. Today it is set for `done` and for todos removed when
their ask closes, but not by `neo.todo.remove` or a failure settle. Now
`writeTodo` sets it on any write that settles a todo, so every
settled item has one, and no second timestamp is stored. A failed item stays a todo, so Neo can still
continue or replace it. Whenever an item's outcome changes, its review row is
deleted. If it moves back to `doing` (`neo.todo.continue`), `finished_at` is
cleared and it counts as open again. If a failed item turns `done` without a
continue (its check passes, `todo-runner.ts`), `finished_at` is set to that
time, not kept from the failure, and it settles again with a new wake. The new operations are listed in `neo-discovery.ts`
with the other goal operations.

**Scope.** All of this applies to goals that have an open, accepted ask, which is how
Neo creates goals (`goal.session.create {askId}` in Neo's root prompt). A goal
without one keeps today's behaviour: `goal.work.start` is refused with
`goal_no_ask`, and the journal refusal below does not apply. That includes a
goal whose ask was settled, or whose only open ask still waits for the
human's yes: it can journal while it waits. Items on an ask that has closed are never listed as
unreviewed, even while the goal has another open ask; closing the ask
already decided them. Giving
those goals an ask is a separate change.

## Placement and code shape

Each new business path is one superpipe pipeline (ADR 0004). Each decision
is a pure function over facts read before it: no database, clock or send
inside. Effects sit at the pipeline's edges.

- `lib/goals/goal-work.ts` (goals subsystem): the `GoalWorkPort` type and
  the goal-side decisions as pure functions. `decideWorkStart` returns
  accept, `goal_no_ask`, `goal_running` or `goal_busy`. `decideJournalAppend`
  returns allow or `goal_idle`. `decideReviewCard` says when an unreviewed
  item is 24 hours old. Nothing here imports `lib/neo` or storage.
- `lib/goals/session-goal-operations.ts`: `goal.work.start` and
  `goal.work.review` as superpipe pipelines, and the journal refusal as a
  step in the existing `goal.journal.append` pipeline. Each reads facts
  through the port, decides, then writes.
- `lib/neo/goal-work-port.ts` (Neo core): the port's implementation. It
  holds the pure `goalWorkState(todo)` mapping, the ask choice for `start`,
  and `lines`. `start` adds the todo through the existing `neo.todo.add`
  path, so its checks run unchanged. Core knows asks and todos only; it
  never branches on a pack id.
- The admission checks (one running, cap of three) are one pure function in
  Neo core, run as a step in the todo admission gate and in the shared
  reopen step.
- `storage/repositories/neo-ask-todo-repository.ts`: `writeTodo` compares
  the row before and after with a pure `settles(before, after)`, stamps
  `finished_at`, and enqueues the `neo-todo-settled` job in the same
  transaction. Its handler lives in `lib/job-handlers/` and calls into
  `lib/goals`.
- Packs: nothing new. The step's `check` is a pack check, validated by the
  existing pack hooks. Pack status lines reach `lines` through the existing
  `NeoPack` hooks.
- Wiring: the port is built where `SessionGoalSchedules` is built
  (`rpc-handlers/family-operations/goals.ts`) and passed in.

## 1. A wake leaves work behind

New operation `goal.work.start {goalId, title, instruction, check, target?, hold?}`.
It passes them to the port as the step. `check` is required, as in
`neo.todo.add`. The port adds the todo with `after: []`, since a started
item waits on no earlier step. `hold` takes the same release
conditions as `neo.todo.hold` (`until`, `reviewAt` or `decision`), and the
daemon applies them itself, so a goal owned by its own session, which cannot
call the Neo-only `neo.todo.hold`, can still record a waiting step. `target` defaults to the goal's owner session.

Any `goal.journal.append` that is not a review is refused when the goal has
next steps, no `running` item, and `goal.work.start` would be accepted right
now. If start would be refused for any reason, the append goes through. A review is an append whose `runId` is one
the daemon delivered in a review wake for this goal
(`goal-review:<schedule>:<nextRunAt>:<cursor>`, built in
`SessionGoalSchedules`). The daemon records each `runId` when it delivers the
wake, and accepts each one once, so a late answer to an older review wake
still lands as a review. A made-up `goal-review:` `runId` is not a
review. Every other append counts, including one with no `runId`, so leaving
out or inventing the `runId` does not get around the rule. The refusal
is `goal_idle: start a next step with goal.work.start`. A step that cannot
advance is started with `hold`, so it becomes a work item held with a release
condition under the rules in `work-waits.md`. "Waiting on X"
is then a todo the daemon can check, not a sentence in the journal.

A goal with no next steps may append. It still must say what direction it
lacks to its owner or Neo, as today.

## 2. Waiting on the human does not block the goal

A chain of todos linked by `after` counts as one item: Neo adds all ask
steps that way before the first starts (`neo/system/root.md`), and only one
step of a chain runs at a time. The rule is about starting new items, not
resuming old ones. While one item is `running`, a new independent item can
be started only with `hold`: `goal.work.start` without `hold` is refused
with `goal_running`, and a wake reports on the running item instead. Items
that are `waiting_human` or `waiting` do not count, so the goal starts its
next independent step while the human has not yet answered. An item that
was already open keeps every path back to running it has today: a
`neo.todo.continue` to its worker, a released hold, a stalled rescue, an
answered question, or an edit of its `after`. So two items can run at once
after a wait ends. At most three unsettled items per goal keep this from
spreading. Over the cap, `goal.work.start` is refused with `goal_busy`.
Both checks run in the todo admission gate for every ask with a `goal_id`,
on the paths that add an item or reopen a settled one: `neo.todo.add`,
`neo.todo.continue` on a `done`, failed or removed todo, and
`neo.todo.edit` when it changes a `done` todo's check, which reopens it
today (`neo-todo-mutation-planning.ts`). The gate sits in the shared
planning step that moves a settled todo back to open, so a later reopen
path goes through it too. A todo added with
`after` on an open item of the same goal joins that item's chain and is
not checked. No path adds or reopens independent goal work around either
rule. A failed item is settled, so it leaves the cap at once, and its
review decides whether to retry, replace or remove it.

## 3. Every outcome is reviewed

When a `neo-todo-settled` job runs for a goal item, the daemon wakes the owner at once. It does not wait for the next schedule.
The wake carries the item and its report.

The owner resolves it with `goal.work.review {goalId, workId, summary?,
nextSteps?}`, which writes its `goal_work_reviews` row. Every later wake lists unreviewed
items first. An item still unreviewed after 24 hours opens one card for the
human on the goal's ask, through the existing review card path
(`SessionGoalSchedules.reviewAsk`).

## Relation to other designs

- The open stall-recovery design (#11939), §1 (wake Neo when nothing is
  running), stays as the Neo-wide safety net.
- Its §2 (three no-effect work runs) becomes rare under §1 here, and stays as a
  backstop.
- `work-waits.md` supplies the hold conditions that §1 relies on.

## Slices

1. The port, its Neo implementation, and `goal.facts` reading its ask, todo,
   pack and answer lines through `lines`. Facts stay the same. The settle job and
   the `finished_at` stamp come in slice 3 with its migration.
2. `goal.work.start`, the one-running rule and the cap, the journal refusal,
   and one line in each goal wake prompt.
3. Settled outcomes, the immediate owner wake, `goal.work.review`, and the
   24-hour card. Its migration sets a missing `finished_at` on already
   settled todos from `updated_at`, and writes a review row for every todo
   already settled, so old work does not open cards on deploy.
4. The rest of `SessionGoalSchedules`' Neo use moves behind the port
   (`askProblem`, `linkAsk`, `openReviewCard`, `reviewCard`, `inFlight`,
   `inTransaction`). `askProblem` covers all three ask checks in
   `goal.session.create`: early, in the transaction, and in the catch path. The answered-question
   lines already come through `lines` since slice 1. Behaviour and card
   text stay the same.

## Done when

- A goal with a next step that waits on nothing has a running todo within one
  wake.
- A wake that tries to journal "nothing moved" without a running item is
  refused.
- While one item waits on the human, the goal starts its next independent step.
- A settled item wakes the owner within one minute. An item left unreviewed
  for 24 hours shows the human one card.
