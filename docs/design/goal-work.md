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

Goals are also tangled with Neo. `SessionGoalSchedules` reads Neo's ask and
todo repository, Neo's packs, Neo's human cards and Neo's proposal rules
(its imports), and a goal's work is whatever todos sit on its Neo asks.
Nothing else can use goals without being Neo.

The older Space goals had the missing pieces. Each check-in created a task,
the goal kept an active-task pointer, and a finished task left an outcome
notification that the owner had to resolve. They also showed what to avoid.
A task waiting for human approval still counted as active, so later
check-ins were skipped and only logged. Pending outcomes waited for an owner
agent, and nothing escalated when no one resolved them.

## Goals is its own system

Goals is a subsystem in `lib/goals/`, like `scheduler/` and `tasks/`. It owns
goals, their work items, their states, their wakes and their reviews, and
knows nothing about Neo. Everyone uses it through the same operations:

- Neo creates goals, owns some, and does their work.
- A goal session owns its goal and runs its wakes.
- The human reads and edits goals in the Goals UI on web and phone: next
  steps, items, approval, pause and stop.

What a caller may do is the operation's policy, not a separate path per
caller. Neo is a client of goals and a provider of work for them; goals
never call into Neo. The dependency runs one way, as the scheduler's does:
subsystems register with it, it does not import them (`neo-company.md`,
Placement).

The fix to the stall is a state machine inside goals. Every active goal and
every item is always in one named state, each state names the event that
leaves it, and the daemon, not the model, applies the transitions. There is
no catch-all: no idle sweep, no "N runs without effect" counter, no reminder
ladder. A case the tables do not name is a bug in the tables.

## The loop

Goals is a primitive, not a workflow. A goal is a long-term aim that may be
vague. It is not given steps in advance. It makes its own, one at a time, in
the same loop whatever the work is (code, marketing, sales, travel plans or
the human's calendar):

1. **Plan.** From the aim, what has been done, and the current state, the
   owner picks the next step and what "done" means for it.
2. **Start.** The step becomes an item and goes to whoever does it.
3. **Re-ground.** When the step actually begins, which may be hours after it
   was planned, its doer reads the step's brief first. The brief is built at
   that moment, not when the step was planned.
4. **Do and check.** The doer works, then checks the result against the
   step's done-when, and writes a handoff.
5. **Review.** The owner reads the outcome and the handoff against the aim
   and the current state, updates the running summary and the next steps,
   and the loop goes to 1.

Goals knows nothing about the domain. Done-when is text; a provider may add
its own machine check (Neo's pack checks), but goals only stores the result.

**The brief** (`goal.item.brief {itemId}`) is computed by the daemon from
the goal's current records each time it is read:

- the aim: title, description, done-test and metrics;
- the running summary and next steps as they are now;
- the step: title, instruction, done-when;
- the handoffs of the last settled items, newest first;
- what changed since the step was planned: goal revisions since the one
  stored on the item, items started or settled since, and journal entries
  since.

The doer's first act is to read it; a provider passes it with the work
(Neo puts it in the todo's instruction at dispatch). If what changed makes
the step wrong, the doer reports that as its outcome (`failed`, with why)
instead of doing a step that no longer fits.

**The handoff** is required when an item settles: what was done, the
evidence, what changed in the world, what was learned, and what it
suggests next. `goal.item.report` with a settled state is refused without
it. It is what the next step's brief carries forward.

**The review** (`goal.item.review`) carries the goal revision the owner
read (`observedRevision`). If the goal changed after that, the review is
refused with `goal_changed` and the owner reads again, as the Space goals'
outcome review does (`claim-admission-gates.ts`). So a summary or next
steps written from a stale view never overwrite a newer one.

## Items

A goal's work is its own records:

```sql
goal_items(id, goal_id, title, instruction, done_when, state, outcome,
           detail, handoff, provider, work_ref, revision, goal_revision,
           created_at, started_at, settled_at, reviewed_at)
```

An item is one step of the goal. `goal_revision` is the goal's revision
when the step was planned; the brief's "what changed" starts from it. `provider` names who does it and
`work_ref` is that provider's own reference (for Neo, a todo id). An item
with no provider is done by hand: the human or the owner reports it. Goals
stores no Neo fields; `detail` is the one line the provider reports for the
UI and the wake.

| Item state | Meaning | Left by |
| --- | --- | --- |
| `running` | being done, or queued to be done | the provider's report |
| `waiting` | waits on something the daemon will see happen | the provider's report |
| `waiting_human` | waits on the human's answer | the provider's report |
| `needs_attention` | the provider cannot go on without its operator | the provider's report after the operator acts |
| `settled` | finished, with outcome `done`, `failed` or `removed` | a reopen (`goal.item.reopen`) |

A provider reports with `goal.item.report {itemId, revision, state,
outcome?, detail}`. `revision` is the provider's own counter for that work;
a report at or below the stored revision is ignored, so repeats and late
reports cannot move an item backwards. Each accepted report that changes
the state enqueues a `goal-item-changed` job `{itemId, revision}` in the
same transaction, so the change and its job commit or roll back together.
Settling stamps `settled_at`; reopening clears it and `reviewed_at`.

## Goal states

These apply to goals with status `active`; a paused, completed or archived
goal is not woken and starts nothing. A goal's state is a pure function of
the goal and its items (`goalState(facts)`), recomputed on every item
change, goal update or answer. The first matching row wins.

| Goal state | When | What happens | Left by |
| --- | --- | --- | --- |
| `unapproved` | no recorded approval of its mandate | nothing is woken; the human approves in the UI or through Neo | an approval |
| `needs_review` | an item is `settled` and not reviewed | the owner is woken with those items | `goal.item.review` on each |
| `needs_attention` | an item is `needs_attention` | that item's provider is told (`onAttention`) | the provider's next report |
| `needs_direction` | no next steps and no unsettled item | the goal shows as needing the human | the human's answer, or next steps set |
| `owner_stalled` | the owner's session went idle after a `can_start` wake and the goal is still `can_start` | the goal shows as needing the human, with its next steps | an item becoming `running`, or the human's answer |
| `can_start` | next steps, no `running` item, fewer than three unsettled items | the owner is woken to start one | an item becoming `running`, or the owner going idle without one |
| `running` | at least one `running` item | no work wake; the item's own changes bring reports | no item `running` |
| `busy` | next steps, no `running` item, three unsettled items all waiting | no work wake | any item change |

"Shows as needing the human" means goals sets the state and emits a
`goal-needs-human` job `{goalId, state, revision}` in the same transaction.
The Goals UI shows every goal in those states. A subscriber may relay it:
Neo's handler opens one card for it on the goal's ask, because only Neo
writes cards, and records the human's answer back with `goal.session.update`
or `goal.approve`. Goals do not open cards themselves.

A `needs_review` goal still in that state 24 hours after entering it emits
`goal-needs-human` once, the same way. That is the state's own human step at
a fixed time, not a retry; a later entry starts a new 24 hours.

## Wakes and the owner's operations

Work wakes are delivered only on entering `can_start` or `needs_review`:
from the `goal-item-changed` job, from goal creation, or from a goal update
whose new state is one of those. The handler skips a job whose revision has
moved on, and delivers the wake under the existing submission receipt
(`JobQueueRepository.commitSubmissionReceipt`) keyed
`goal-wake:<goalId>:<itemId>:<revision>`, so a retried job sends nothing.
The hourly work schedule is removed. The daily review schedule stays; a
review is a different job from work.

A `can_start` wake must end with an item `running`. The daemon sees the end:
the owner's session returns to idle (`processing-state-manager.ts`). If the
goal is still `can_start` then, it enters `owner_stalled`, once per wake.

The owner, or the human, starts an item:

```
goal.work.start {goalId, title, instruction, doneWhen, check?, provider?, hold?}
```

It creates the item and, with a provider, hands it over (`provider.start`).
`provider` defaults to the goal's default provider, set at creation; Neo
creates goals with itself as provider. Without one, the item is manual and
starts `running`. `hold` asks the provider to start it held, with a release
condition (`until`, `reviewAt` or `decision`), so a step that cannot advance
yet becomes a `waiting` or `waiting_human` item instead of a sentence in the
journal.

Starting is refused with the state as the reason: `goal_unapproved`,
`goal_running` (no `hold` while an item runs) or `goal_busy` (three
unsettled items). Waiting items do not count against `goal_running`, so the
goal starts its next independent step while the human has not answered. An
item can go back to `running` from a wait (a released hold, an answer, a
rescue), so two items can run after a wait ends; the cap of three bounds
that. `goal.item.reopen` on a settled item passes through the same check.

Any `goal.journal.append` that is not a review is refused with `goal_idle:
start a next step with goal.work.start` while the goal is in `can_start`. A
review is an append whose `runId` is one the daemon delivered in a review
wake for this goal (`goal-review:<schedule>:<nextRunAt>:<cursor>`); the
daemon records each when it delivers the wake and accepts each once.

`goal.item.review {goalId, itemId, observedRevision, summary?, nextSteps?}`
stamps `reviewed_at`, under the revision check above. A manual item is reported with `goal.item.report` by its
owner or the human.

## Neo as a provider

Neo registers with goals as a provider, the way subsystems register sources
with the scheduler:

```ts
interface GoalWorkProvider {
  id: string;
  start(item: GoalItemStart): { workRef: string } | { reason: string };
  onAttention(item: GoalItemRef): void;
}
```

`start` adds a todo for the item to the goal's ask through the existing
`neo.todo.add` path, so its checks run unchanged: `check` is required for a
Neo item, and adding to the ask the human accepted needs no new yes
(`requireAcceptedAsk`). Neo keeps its own link from ask to goal
(`neo_asks.goal_id`); goals does not see asks.

Neo reports each todo change. Its private `writeTodo`, the one write every
path goes through (`updateTodo`, `commitState` and `recompute` used by the
runner's sweep and by `neo.todo.remove`, claims, question effects and card
rewrites), compares the item state before and after with a pure
`neoItemState(todo)`. When it changes, it enqueues a `todo-goal-report` job
`{todoId, revision}` in the write's transaction; `revision` is a new counter
on `neo_todos`, bumped by every write. The job calls `goal.item.report` with
that revision. A chain of todos linked by `after` is one item; its state is
its first unfinished step's.

| Item state | Neo todo |
| --- | --- |
| `running` | `doing`, or `todo` queued for the runner |
| `waiting` | `blocked` on `check`, `stalled`, or `held` with `until` or `reviewAt` |
| `waiting_human` | `blocked` on `question` or `needs-human`, or `held` with `decision` |
| `needs_attention` | `blocked` on `worker` or `environment` |
| `settled` | `done`, `removed` (outcome `removed`), or `blocked` on `failure` (outcome `failed`) |

Every hold has a release condition or a review time (`work-waits.md`), so
every todo lands in one row. `detail` is today's `Todo …` line with the
pack's status line (`NeoPack.todos.statusLine`), so `goal.facts` keeps
showing it. `onAttention` wakes Neo with the item, because continuing,
redispatching and removing todos are Neo's operations (`neo.todo.continue`,
`neo.todo.remove`, `neo.todo.redispatch`). Reopening a settled Neo todo
(`neo.todo.continue`, or `neo.todo.edit` with a new check on a `done` todo)
calls `goal.item.reopen` first, in the shared planning step that moves a
settled todo back to open, so it passes the same cap.

No Neo-wide "nothing is running" wake is needed: every active goal is in a
state whose exit is named above, and Neo's todos outside goals keep their
own exits (held todos release on their condition or review time,
`work-waits.md`).

## Approval

A goal starts `unapproved` unless its creator passes an approval the human
gave. `goal.approve {goalId, by, evidence}` records it. In the UI the human
approves directly. Neo passes the human's yes on the goal's proposal, as it
creates goals today from an accepted ask (`goal.session.create {askId}`):
Neo checks the ask, then calls goals with the approval. Goals stores who
approved and when, not the ask. Existing goals with an accepted linked ask
are migrated as approved.

## Workers whose identity was never recorded

Separate from goals, but part of the same overnight stall. A Claude Desktop
session whose `work_started_sessions` row predates identity recording has no
provider, model or effort, so every todo send to it is refused as a
mismatch (`recordedIdentity`, `work-operations.ts`). Each case has one
answer:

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

- `lib/goals/`: `goal_items` storage, the pure `goalState`,
  `decideWorkStart` and `decideJournalAppend`, the operations
  (`goal.work.start`, `goal.item.report`, `goal.item.reopen`,
  `goal.item.review`, `goal.approve`) as pipelines, the journal refusal as a
  step in `goal.journal.append`, the `GoalWorkProvider` contract, and the
  wake handlers. It imports nothing from `lib/neo` or Neo storage.
- `lib/neo/goal-provider.ts` (Neo core): the provider, the pure
  `neoItemState(todo)`, the report job and the `goal-needs-human` card
  handler. Core knows asks and todos; it never branches on a pack id.
- `storage/repositories/neo-ask-todo-repository.ts`: `writeTodo` bumps
  `revision` and enqueues the report job.
- `lib/drivers/work-operations.ts`: `recordedIdentity` per its table.
- Packs: nothing new. A Neo item's `check` is a pack check, validated by
  the existing pack hooks.
- Policies: the goal operations accept the human's devices as callers, so
  the Goals UI uses the same operations as Neo and goal sessions.
- `neo_goals` keeps its name; renaming the table is not part of this.

Today `SessionGoalSchedules` reads Neo for linking asks, review cards,
transactions, review context and answered-question lines. Each moves to the
side that owns it. Ask linking and its three checks in `goal.session.create`
(before any goal row exists, in the write transaction, and in the catch
path, with the same rejection text) stay in Neo, which then calls goals with
the approval. Review cards become `goal-needs-human` jobs that Neo's handler
turns into cards. Review context and answered questions come from the
goal's own items and journal.

## Prompts

- `goals/session-cycle.md` and `neo/system/goal-cycle.md` drop "When nothing
  can advance, record 'nothing moved; waiting on X'". The wake names the
  goal state and its items; the prompt says to end a `can_start` wake with
  `goal.work.start`, and a `needs_review` wake with `goal.item.review` on
  each item, written from the handoffs and the current state.
- Every step's doer is told to read `goal.item.brief` before anything else,
  and to end with a handoff.
- `goal-cycle.md` keeps "every new ask is a proposal", and adds that a step
  inside an approved goal is started with `goal.work.start` without a new
  yes.

## Not in this design

Review-bot round trips on chained PRs, and deploying to the Mac mini along
with the laptop, were also seen overnight. They are separate changes.

## Slices

1. `goal_items`, `goal.item.report`, `goal.approve`, the provider contract,
   and Neo as provider reporting todo changes. The approval migration.
2. Goal states, `goal.work.start`, `goal.item.reopen`, the cap, the journal
   refusal, the brief and the required handoff, and the prompt lines.
3. Wakes on state entry, `owner_stalled`, `goal.item.review`,
   `goal-needs-human` and Neo's card handler; the hourly work schedule
   removed. Its migration creates items for open todos on goal asks and
   marks every already settled one reviewed, so old work opens no cards on
   deploy.
4. `SessionGoalSchedules` stops reading Neo; each piece moves as listed
   under Placement. The Goals UI shows states and items and can edit them.
5. `recordedIdentity` per its table.

## Done when

- `lib/goals` imports nothing from Neo, and the Goals UI uses the same
  operations as Neo.
- Every active goal is in one state from the table, and the UI shows it.
- A step that starts after the goal changed gets a brief that names the
  change, and a review written from an older revision is refused.
- A goal in `can_start` has a running item by the end of its wake; a journal
  "nothing moved" there is refused.
- While one item waits on the human, the goal starts its next independent
  step.
- An item changing state wakes whoever its new goal state names within one
  minute, once per change.
- A pre-identity Claude Desktop session with model and effort in its
  transcript receives matching todo work.
