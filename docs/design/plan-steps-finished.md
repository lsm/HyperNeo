# A plan's steps are marked early and finished whole

Status: proposal, 2026-12-01. Design only. Paths without a prefix are under
`packages/daemon/src/lib/neo/`; `lib/…` and `storage/…` are under `packages/daemon/src/`,
and `tests/…` under `packages/daemon/`. Builds on [todo-kinds](todo-kinds.md), whose plan rule
(steps, check, sign-off) stays.

## Why

An ask carried out an approved plan of eight parallel lanes. A proposal opens without
todos (`proposal_todos`, `ask-record-operations.ts`), so after the human approved it Neo
filed one todo per lane with `neo.todo.add`. Each lane needed several PRs. Each todo's check was "the lane's
first PR merged", and "continue in later PRs" was prose in the instruction. Every lane
stopped after its first PR. Traced through the code:

1. **Nobody decided it was a plan.** `plan` is optional on `neo.todo.add`
   (`todo-operations.ts`, `Add`) and absent from the `TodoDraft` that `neo.ask.propose`
   takes. Neo left it out, so these todos were stored with `plan = 0`.
2. **The pack guessed no.** The coding pack's `todos.plan` hook (`packs/coding/todo-prs.ts`)
   answers true only when a PR changes `docs/design/**`. These lanes had no such PR, because
   the plan lived outside the repository.
3. **The check alone closed each lane.** When the PR merged, the runner's
   `neo.todo.recompute-committed` (`todo-runner.ts`) committed done through
   `recompute` (`storage/repositories/neo-todo-runner-state.ts`). That runs
   `neoPlanRefusal` only for a plan, so nothing else was asked.
4. **The worker's "next PR" was free text.** A worker's closing turn becomes `todo.report`
   (`planNeoTodoSettled`, `todo-runner.ts`), and no decision reads it. One worker ended
   with "the next PR is the run loop itself" and then went idle.
5. **Nothing was left to wake anyone.** `neoAskPlanGap` and the attention sweep
   (`attention/sweep.ts`) look only at plan or `producesFollowUp` todos. The ask stayed
   open with no live todo for the remaining lanes.

The todo-kinds rule was sound but never reached. Two separate faults need fixing:

- A todo with a worker closes on its check even though the worker has not finished the
  instruction.
- Nothing makes Neo decide whether something is a plan.

## The design

### 1. A todo with a doer is done only when the doer says its instruction is done

A check says the evidence exists. It does not say the whole instruction is done. So a todo
that has a doer session closes only when both hold:

- its check passes;
- the doer, asked after that, reports that nothing in its instruction remains.

**The report.** `message.send` gains `remaining: { todoId, items: string[] }`, valid only
with `kind: 'done'`. It names its todo the way the `question` envelope does, because one
session can be the doer of several todos. An empty `items` means the doer's whole
instruction is done.

**Wiring.** `message.send` already hands every report to Neo's report handler, the
`neo.workerQuestionReport` pipeline in `service.ts`, which records a plan check's `check`
today. A new step in that pipeline records `remaining`:

1. Read the named todo and the sender's `do` role on it from `neo_todo_roles`, the same
   lookup as the plan check's `doer`.
2. Run the pure `planNeoRemainingRecord(todo, sender, report, now)`. It drops a report
   from a session that is not the todo's doer.
3. Write `neo_todos.remaining_json`. The report is stored under the latest sent
   question: `{ asked: { at, key, input, doer }, report: { at, session, items } }`.

**Binding to the instruction.** `key` is a hash of the todo's current `instruction` and
`doneWhen`. It is computed by the pure `neoRemainingKey(todo)`. A question and its answer
count only while `key` equals `neoRemainingKey` of the todo as it is now. So any accepted edit
to either makes both stale; once a todo has work, that is in practice a done-when or check
edit, since `has_work` fixes the instruction. No new invalidation write is needed: the next
decision sees a key mismatch and asks again.

**Binding to the doer.** `asked.doer` is the session that was asked. The daemon can replace
a stalled doer (`neo.todo.redispatch`, `neo.todo.rescue-stalled` in `todo-runner.ts`), and
the new worker's start brief does not carry the question. So a question counts only while
`doer` is still the todo's `do` session as well; after a replacement the next decision
asks the new doer.

**The decision.** One pure function decides, `neoDoneByDoer({ todo, remaining, input })`, where `input` is
the recorded outcome of the queued question, if any. It
runs only after the check has passed, on both paths that finish a todo by its check:

- in `recompute`;
- on `neo.todo.edit` with `done: 'met'` or `done: 'reported'`. That path already runs the
  check through `requireNeoTodoMayFinish` (`storage/repositories/neo-todo-mutation-commit.ts`). When the check
  passes, it calls `neoDoneByDoer`; a todo with a doer and no current `[]` answer is
  refused with `remaining_unreported`, and the ask is sent.

`neo.todo.done` stays the override it is today. Its tool text says an unmet check does
not refuse it, and the human's "mark done" card uses it (`daemon-cards.ts`). It is an
explicit decision, with a reason, that the work is finished or no longer needed, so it
skips the doer's answer the same way it skips the check. The incident was not this path:
the lanes closed because their checks passed.

| Facts | Decision |
|---|---|
| no doer session (a todo Neo or the human finishes itself, `human_confirmed`, evidence-only), or a legacy row | done, as today |
| no sent question, its `key` is stale, or it was asked of an earlier doer | `ask` |
| question current, no report after it | stay open with `remaining_unreported`; Neo is woken after the usual idle time |
| question current, a report after it with `items` empty | done |
| question current, a report after it with `items` not empty | `continue`: a new question, so the doer's next report answers it |

**Delivery.** The `ask` and `continue` effects run at the edge of
`neo.todo.recompute-committed`. Each sends the doer one message through the existing
continue path, the same one `neo.todo.continue` uses.

That path has three outcomes today, all returned as `{ ok: true, todo, records? }`: it
sends at once; or, for a local worker, it queues a follow-up in `work_delivery_inputs` and
returns before delivery (`queueFollowUp`); or it sends nothing and returns only a record,
such as `not_started` when the todo has no session to continue
(`requireNeoTodoContinuable` in `todo-runner.ts`). The shape does not tell them apart
without parsing the record text. So the Decide slice adds a `sent` field to that ok result:
`{ delivered: true }` for the first, `{ input: <id> }` for the second, and none for the
third. Only a result with `sent` counts as accepted. `asked` is written on acceptance,
and `input` names the queued follow-up, or is null for a send that already returned
delivered. The write that decides to ask also stores `asked` as `pending` with an id of its
own, so no reply can fall between the two, and a new id drops the replies to the question
before. A confirmed send updates only the question with that id.
While `input`'s outcome is still empty, the question counts as sent and the todo
waits for the answer as usual. Two failures are possible:

- The question is unsent when the continue path returns a failure or any result without a
  delivery or an input id, or when the queued follow-up's recorded outcome is a failure
  (`WorkerInputJobs.recordFailure`), for example because the doer session is gone. Then
  `asked` is not written, or is dropped. The todo is committed `blocked` with
  `blockedBy: 'check'` and reason `remaining_unsent`, the way `neoPlanRefusal` blocks a
  plan (`storage/repositories/neo-todo-runner-state.ts`). That state change wakes Neo, as
  any move to `blocked` does today. The todo stays checkable, so the next recompute sends
  the question again. A todo is never left waiting, unseen, for an answer to a question
  that was not sent.
- If the daemon stops before the send is confirmed, a `pending` question with no reply is
  sent again with the text stored on it. The doer may get it twice, which is harmless: the latest report wins.

`continue` is recorded like `ask`: an accepted send writes `asked` with the same
`key` and the send time. The earlier report is now before the current question, so it no
longer counts, and the todo waits for the doer's next `remaining` answer.

**A reply without `remaining`.** A `kind: done` report from the doer that lacks `remaining`
is noted on the question, and the doer is asked once more. A second such reply blocks the
todo with `remaining_unanswered`, wakes Neo and resets the count, so a later
`neo.todo.continue` is not undone. The report names no todo, so a doer with several asked
todos has it noted on each; matching only one would leave all of them waiting.

The two messages:

- **ask:** "Your check passed. Reply with message.send kind done and remaining {todoId:
  <id>, items}: what in your instruction is still not done, or [] if all of it is." The doer's instruction is
  quoted in full.
- **continue:** "Not done yet. Continue with: <items>. When you finish, reply with
  message.send kind done and remaining, as before."

The doer keeps working in the same todo. A lane is not closed by filing a successor, and
no count of dependents stands in for the work. If Neo wants part of the remaining work in
another todo, it files that todo and tells the doer with `neo.todo.continue` to leave that
part. The doer's next `remaining` answer leaves it out. Neo cannot rewrite the instruction
instead: `neo.todo.edit` refuses new work on a todo that already has an instruction
(`has_work` in `planNeoTodoEdit`).

This replaces the free-text read in point 4 of Why. In the incident the instruction said
"continue as further PRs", so the doer, asked after its first PR merged, lists the next
PRs and keeps going.

**Accepted limit.** A doer that answers `[]` to its quoted instruction while work remains
is trusted, the same way a passing check is trusted. Catching it would need a second judge
on every todo, and this design does not add one. The incident was not this case: the work
left was written in the instruction and in the worker's own last message, and no one asked.
For plan steps, section 3's checker also rejects step checks that end early.

### 2. Every todo says whether it is a plan

`plan` moves from `Add` to `TodoDraft` as a required boolean with no default, so both
`neo.todo.add` and every `neo.ask.propose` draft must state it. The tool text says:

- A todo that writes a design or a work plan is a plan.
- An ask that carries out a plan written elsewhere starts with a plan todo. Its evidence is
  that plan, and the lanes are its steps (`after: [plan]`).

A step cannot start until its plan is done (`neoTodoReady`), and a plan is done only after
its check and sign-off. So with a plan todo, the lanes are checked against the plan before
any work starts.

**Admission for outside plans.** A proposal has no todos yet, so the source is stated on
the ask, and the rule runs when todos are added.

- `neo.ask.propose` gains `sourcePlan`, required but nullable: a link or artifact for a
  plan written elsewhere, or `null` to state that there is none. It is stored on the ask
  (`neo_asks.source_plan`), the one place that fact lives.
- The proposal card the human approves shows it, or "no source plan". Neo cannot skip the
  question, and a wrong `null` is in front of the human before approval.
- `neo.todo.add {input}` also opens asks, with no proposal: `claimNeoInputAsk`
  (`storage/repositories/neo-ask-input-worker.ts`) calls `openAsk` directly. So when that
  call opens a new ask, it takes the same required, nullable `sourcePlan` and passes it to
  `openAsk`. When it reuses or binds an existing ask, `sourcePlan` is refused as
  `source_plan_fixed`: the ask's stored value stands.
- `neo_asks.source_plan` is nullable, and NULL means no source plan. Only the two callers
  above take a stated value. The other callers of `openAsk` open asks for the daemon's own
  events and store NULL: `lib/neo/card-ask.ts`, `lib/neo/request-todo.ts`,
  `lib/neo/home/conflicts.ts`, `lib/drivers/codex-setup-question.ts`,
  `storage/repositories/neo-session-track-write.ts`, and the goal card path
  (`lib/neo/goal-sink.ts`), which opens the goal's ask when it has none.
- A goal's ask opened that way has no source plan. A goal that carries out an outside plan
  has its round file a `plan: true` step first, which the round's `StepDraft` allows.
  `neoSourcePlanAfter` orders every later step after that plan todo. Nothing forces the
  round to file it; that limit is accepted.
- An ask with a source plan keeps one invariant over its live todos:
  - its first live todo is a plan;
  - every other live todo lists that plan itself in `after`. It may also list other
    steps, which orders it after them. The plan check and sign-off cover exactly the
    plan's direct dependents (`livePlanSteps`, `todo-follow-up.ts`), so every lane is
    reviewed without changing that rule.
- The pure `neoSourcePlanRefusal(ask, familyAfter)` checks the invariant on the ask's
  todos as they would be after a change, and refuses with `plan_todo_missing`. It runs on
  every change to the ask's todos or their `after`:
  - `neo.todo.add` and the todos of a non-proposal `neo.ask.propose`;
  - an `after` edit, beside `neoPlanStepLoss` (`todo-removal.ts`), which already runs
    there from `storage/repositories/neo-todo-mutation-planning.ts` and
    `storage/repositories/neo-ask-todo-repository.ts`;
  - a removal of the plan itself.

  One check over the result covers every path, so no path can drop a lane from
  review.
- Each todo's `plan` value shows in the ask's todo list, where the human sees the lanes.

**Accepted limit.** If Neo states `null` for a plan that exists only in prose, and the
human approves, no data can reveal it. That case is accepted, not closed. Section 1 still
asks each lane's doer against its quoted instruction. What is lost is the plan check, and
the lane relies on the doer's answer under section 1's accepted limit.

### 3. A plan step's done condition covers the whole step

`neoPlanCheckBrief` gains one rule for the checker: fail if any step's done condition can
pass before that step's work is done. The example is a check on the first of several PRs.

The pack hook changes from guessing to giving facts. `NeoTodoPack.plan?(todo)` is replaced
by `planFacts?(todo, steps): Promise<string | null>`. `steps` are the plan's step todos,
which the daemon already holds for `neoPlanCheckBrief(todo, steps, notes)`, the same way
`refuse` and `record` receive `peers`. Its text is appended to the checker's brief, so the
daemon still writes the brief.

The coding pack supplies:

- the plan's linked GitHub epic, if its artifacts name one, with its child issues;
- each step's check, read from `steps`.

The tool text for coding plan steps says: a step that spans PRs uses
`check: issue_closed` on its issue, and its PRs reference the issue until the last one
closes it. `issue_closed` already exists (`codingIssueCheck`).

Core still never names a pack or a PR.

### 4. Drop the path rule

The coding `todos.plan` hook and its `docs/design/**` read are deleted. So are
`NeoTodoPack.plan` (`pack-contract.ts`), `neoPackPlan`, `neoPackPlanIds`, `PlanPacks`,
`neoPlanFacts` and the `packPlan`/`packPlans` values they feed. Every consumer, from
`git grep` on `dev` (paths under `packages/daemon/src/`):

- `lib/neo/todo-follow-up.ts`, where they are defined; `neoAskPlanGap` drops its packs
  argument;
- `lib/neo/todo-operations.ts`, whose `NeoTodoPolicy` picks `plan` from the pack's todos;
- `lib/neo/todo-runner.ts`, `lib/neo/todo-mutation-operation.ts`,
  `lib/neo/todo-removal.ts`, `lib/neo/question-operations.ts`, `lib/neo/intake.ts`;
- `lib/neo/ask-record-operations.ts`, `lib/neo/attention/sweep.ts`, `lib/neo/service.ts`,
  the callers of `neoAskPlanGap`;
- `lib/rpc-handlers/family-operations/drivers.ts`, which reads `neoPlanFacts` for
  `preparePlanCheck`;
- `storage/repositories/neo-todo-runner-state.ts`,
  `storage/repositories/neo-todo-mutation-planning.ts`,
  `storage/repositories/neo-ask-todo-repository.ts`.

The design-change fact goes with it in the coding pack: `designChanged` and
`readDesignChanged` in `packs/coding/work-prs.ts`, its carry-over in
`packs/coding/work-facts.ts`, `requireDesign` in `packs/coding/work-reader.ts`, and the
hook in `packs/coding/todo-prs.ts`. The delete slice runs `git grep` on these names and
must find none, and typecheck must pass.

A plan is what Neo declared and the checker confirmed.

## Pipelines and pure functions

| Pipeline (effects at its edges) | Pure decision inside |
|---|---|
| `neo.workerQuestionReport` (existing): reads the doer role, writes `remaining_json` | `planNeoRemainingRecord` |
| `neo.todo.recompute-committed` and `recompute` (existing): read the todo, commit state, send the ask or continue message, then record `asked` once the send is accepted | `neoRemainingKey`, `neoDoneByDoer`, then `neoPlanRefusal` |
| `neo.todo.edit` with `done: 'met'` or `'reported'` (existing): run the check, commit, send the ask on refusal, then record `asked` once the send is accepted | `neoDoneByDoer` after the check passes |
| `neo.ask.propose` and `neo.todo.add {input}` when it opens an ask (existing): validate input, write the ask | the required `sourcePlan` |
| `neo.todo.add` and the todos of `neo.ask.propose` (existing): validate drafts against the ask | the required `plan`; `neoSourcePlanRefusal` |
| plan-check start (`preparePlanCheck`, existing): reads the pack's `planFacts` | `neoPlanCheckBrief` |

No decision reads the clock or the database. `now`, the roles, the family and the cards
come in as inputs.

## Old todos

The migration adds `remaining_json TEXT`. It fills only that column with
`{"legacy":true}` on existing rows, in one `UPDATE`, as todo-kinds did for
`plan_check_json`. A legacy todo closes on its check as today. A required `plan` changes
inputs only, so stored rows are not touched.

Deleting the path rule does touch open rows. A todo that the coding hook makes a plan
today has `plan` unset, so after the delete it would close on its check with no steps,
plan check or sign-off. The hook reads PR files, so no SQL migration can tell these rows
apart, and migrations add schema only. So the delete slice has a precondition instead:
before it merges, the live daemon lists the open todos for which `neoPackPlanIds` returns
an id. Each one is finished, or removed and filed again with `plan: true`. The delete PR
records that the list was empty.

## Change plan

Five PRs from `dev`, failing tests first, each building and passing alone.

1. **Record.**
   - The column and its migration.
   - `remaining` on `message.send`.
   - The recording step in `neo.workerQuestionReport` and `planNeoRemainingRecord`.
   - An end-to-end test: a worker's `message.send` with `remaining` lands in
     `remaining_json`, and a non-doer's report does not.

   Nothing reads the column yet.
2. **Decide.** `neoDoneByDoer` in `recompute` and on `neo.todo.edit` with `done: 'met'`
   or `'reported'`, with its ask and continue messages and the `message.send` tool text.
   The continue path's ok result gains `sent`.
   Every new todo with a doer is asked when its check passes, so none is stranded: no
   report needs to exist before the question is sent.
3. **Required plan.**
   - `plan` moves to `TodoDraft` as a required boolean.
   - `sourcePlan` on `neo.ask.propose` and on `neo.todo.add {input}` when it opens an ask,
     required and nullable, stored on the ask and shown
     on the proposal card.
   - `neoSourcePlanRefusal` on every add, `after` edit and plan removal.
   - The goal sink (`lib/neo/goal-sink.ts`), the one programmatic caller of
     `neo.todo.add`, follows the same rules instead of assuming them:
     - a round's `StepDraft` (`lib/goals/goal-round-actions.ts`) gains the required `plan`
       boolean with section 2's tool text, and the sink passes it through;
     - the sink sets `after` with the pure `neoSourcePlanAfter(ask, family)`: the ask's
       live plan todo when it has one, else `[]`. The ask may be proposed, linked by
       `goal.session.create`, or opened by the goal card path with no source plan;
       either way its `sourcePlan` is what it states;
     - if the ask has a source plan and no plan todo yet, a non-plan step is refused with
       `plan_todo_missing`. That takes the sink's existing refusal path, unchanged:
       `applyReceipt` (`storage/repositories/goal-step-worker.ts`) settles the step failed and asks the human
       "The sink refused step …", so the goal waits in the human's queue. After the
       human answers, the next round files the plan step first.

     `tests/unit/1-core/operations/neo-goal-sink.test.ts` covers the sink through the real
     registry.
   - The tool text from section 2.
4. **Checker.** The step-coverage rule in `neoPlanCheckBrief`, `planFacts` in the pack
   contract, and the coding pack's epic and check facts.
5. **Delete.** The coding `todos.plan` hook, `neoPackPlan`, `neoPackPlanIds` and the
   `packPlan` plumbing. It merges only after the open-row list in Old todos is empty.

## Acceptance

One integration case per row. The first case replays the incident and must fail on `dev`.

| Case | Expected |
|---|---|
| a lane todo whose check is its first PR; the PR merges | the doer is asked; the todo stays open |
| the doer answers with items `["next PR"]` | the todo stays `doing`; the doer gets "continue with: next PR" |
| after that continue, the doer sends `kind: done` without `remaining` | the todo stays open; the doer is asked what remains once more |
| a second such reply | blocked with `remaining_unanswered`; Neo is woken; `neo.todo.continue` resumes it |
| the doer later answers with items `[]` | done |
| the todo has another, unrelated dependent | no effect: done still waits for the doer's `[]` |
| a report sent before the check passed | does not count; the doer is asked again |
| asked, and the doer never answers | `remaining_unreported`; Neo is woken |
| a `remaining` report from a session that is not the doer | not recorded |
| asked, then the daemon replaces the stalled doer | the new doer is asked; the old question does not count |
| one session is the doer of two todos and answers for one of them | only the named todo records it |
| the ask is queued for a local worker and its delivery later fails | `asked` is dropped; the todo is blocked with `remaining_unsent` and Neo is woken |
| the continue path returns `not_started` (no session to continue) | no `asked` is recorded; the todo is blocked with `remaining_unsent` and Neo is woken |
| a todo with no doer (finished by Neo or the human, or `human_confirmed`) | done on its check, as today |
| `neo.todo.edit` with `done: 'met'`, and again with `done: 'reported'`, on a todo with a doer whose check has not passed | blocked by the check, as today; no ask is sent |
| the same edit after the check passes, with no current `[]` answer | refused with `remaining_unreported`; the doer is asked; the todo stays open |
| the same edit after the check passes and the doer's current `[]` answer | done |
| `neo.todo.done` on a todo with a doer, check unmet and no answer | done: the stated override, as today |
| a legacy todo | done on its check, as today |
| Neo files a todo for part of the work and tells the doer with `neo.todo.continue` | the doer's next `[]` answer closes this todo; the new todo carries that part |
| a `[]` report recorded, then the check and done-when are edited before recompute | the stale report does not close the todo; the doer is asked again |
| the ask send fails (the doer session is gone) | no `asked` is recorded; the todo is blocked with `remaining_unsent` and Neo is woken; the next recompute sends it again |
| the daemon stops after a delivered ask, before `asked` is written | after restart the doer is asked again; its latest report decides |
| the doer answers `[]` while work remains | done: accepted limit, as with a passing check |
| `neo.todo.add` without `plan`, or `neo.ask.propose` without `sourcePlan` | refused by the schema |
| `neo.todo.add {input}` that opens a new ask without `sourcePlan` | refused |
| `neo.todo.add {input}` with a source plan, then a lane with `after: []` on that ask | refused with `plan_todo_missing` |
| `neo.todo.add {input}` with `sourcePlan` on an ask that already exists | refused with `source_plan_fixed` |
| a goal round files a step with `plan: true` or `plan: false` | added with that value |
| a goal round on an ask with a source plan files a step after its plan todo exists | added with `after: [plan]`; it is in the plan check and sign-off |
| a goal round on an ask with a source plan and no plan todo files a non-plan step, through the real registry | refused with `plan_todo_missing`; the step settles failed; a "sink refused" question is open; the goal waits on the human |
| the goal card path opens the goal's ask; a round files a `plan: true` step, then a non-plan step | the ask's `source_plan` is NULL; the second step is added with `after: [plan]` |
| a proposal with `sourcePlan` and no todos | accepted; the card shows the source |
| a proposal card | shows the source plan or "no source plan" |
| after approval, the first `neo.todo.add` on an ask with a source plan is not a plan | refused with `plan_todo_missing` |
| a later todo on that ask whose `after` lists a step but not the plan itself | refused with `plan_todo_missing` |
| a later todo `after: [plan, stepA]` | accepted; it is in the plan check and sign-off |
| steps A and B after the plan; B is edited to `after: [A]` | refused with `plan_todo_missing`; B stays a step |
| a step edited to `after: []` | refused with `plan_todo_missing` |
| the plan removed while lanes depend on it | refused with `plan_todo_missing` |
| `sourcePlan: null` and every draft `plan: false` for a prose-only plan | accepted as stated; each lane still asks its doer under section 1 |
| an ask carrying out an outside plan, with a plan todo and lane steps | the lanes wait for the plan's check and sign-off |
| a plan whose step checks the first of several PRs | the checker fails it; no check is recorded |
| a coding plan linked to an epic | the checker's brief lists the epic's child issues |
| a PR that changes `docs/design/**` on a todo marked `plan: false` | not a plan; section 1 still applies |
