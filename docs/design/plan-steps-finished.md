# A plan's steps are marked early and finished whole

Status: proposal, 2026-12-01. Design only. Paths without a prefix are under
`packages/daemon/src/lib/neo/`. Builds on [todo-kinds](todo-kinds.md), whose plan rule
(steps, check, sign-off) stays.

## Why

An ask carried out an approved plan of eight parallel lanes. Neo filed one todo per lane
through `neo.ask.propose`. Each lane needed several PRs. Each todo's check was "the lane's
first PR merged", and "continue in later PRs" was prose in the instruction. Every lane
stopped after its first PR. Traced through the code:

1. **Nobody decided it was a plan.** `plan` exists only on `neo.todo.add` and is optional
   (`todo-operations.ts`, `Add`). The `TodoDraft` that `neo.ask.propose` uses has no
   `plan`, so these todos were stored with `plan = 0`.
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

**The report.** `message.send` gains `remaining: string[]`, valid only with
`kind: 'done'`. An empty list means the doer's whole instruction is done.

**Wiring.** `message.send` already hands every report to Neo's report handler, the
`neo.workerQuestionReport` pipeline in `service.ts`, which records a plan check's `check`
today. A new step in that pipeline records `remaining`:

1. Read the sender's `do` role from `neo_todo_roles`, the same lookup as the plan check's
   `doer`.
2. Run the pure `planNeoRemainingRecord(todo, sender, report, now)`. It drops a report
   from a session that is not the todo's doer.
3. Write `neo_todos.remaining_json`. The report is stored under the latest sent
   question: `{ asked: { at, key }, report: { at, session, items } }`.

**Binding to the instruction.** `key` is a hash of the todo's current `instruction` and
`doneWhen`. It is computed by the pure `neoRemainingKey(todo)`. A question and its answer
count only while `key` equals `neoRemainingKey` of the todo as it is now. So editing the
instruction or done-when makes both stale. No new invalidation write is needed: the next
decision sees a key mismatch and asks again.

**The decision.** One pure function decides, `neoDoneByDoer({ todo, remaining })`. It
runs only when the check has passed:

| Facts | Decision |
|---|---|
| no doer session (Neo-done, `human_confirmed`, evidence-only), or a legacy row | done, as today |
| no sent question, or its `key` is stale | `ask` |
| question current, no report after it | stay open with `remaining_unreported`; Neo is woken after the usual idle time |
| question current, a report after it with `items` empty | done |
| question current, a report after it with `items` not empty | `continue`, then `ask` again once the doer reports done |

**Delivery.** The `ask` and `continue` effects run at the edge of
`neo.todo.recompute-committed`. Each sends the doer one message through the existing
continue path, the same one `neo.todo.continue` uses.

`asked` is written only after that send returns delivered. Two failures are possible:

- If the send fails, nothing is recorded, so the next recompute asks again. A todo is
  never left waiting for an answer to a question that was not sent.
- If the daemon stops after the send but before the write, the doer gets the same
  question twice. A duplicate question is harmless: the latest report wins.

`continue` records nothing. The doer's next done report leads to a fresh `ask`.

The two messages:

- **ask:** "Your check passed. Reply with message.send kind done and remaining: what in
  your instruction is still not done, or [] if all of it is." The doer's instruction is
  quoted in full.
- **continue:** "Not done yet. Continue with: <items>."

The doer keeps working in the same todo. A lane is not closed by filing a successor, and
no count of dependents stands in for the work. If Neo wants part of the remaining work in
another todo, it edits this todo's instruction. That changes `key`, so the doer is asked
again against the new text.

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

**Admission for outside plans.** `neo.ask.propose` gains `sourcePlan`. It is required but
nullable: a link or artifact for a plan written elsewhere, or `null` to state that there
is none. With a value, the ask is refused with `plan_todo_missing` unless exactly one
draft is a plan, and every other draft lists that plan in `after`.

The proposal card the human approves shows `sourcePlan` (or "no source plan") and each
draft's `plan` value. Neo cannot skip the question. A wrong `null` or `false` is Neo's
explicit statement, and it is in front of the human before any work starts.

**Accepted limit.** If Neo states `null` for a plan that exists only in prose, and the
human approves, no data can reveal it. That case is accepted, not closed. Section 1 still
asks each lane's doer against its quoted instruction. What is lost is the plan check, and
the lane relies on the doer's answer under section 1's accepted limit.

### 3. A plan step's done condition covers the whole step

`neoPlanCheckBrief` gains one rule for the checker: fail if any step's done condition can
pass before that step's work is done. The example is a check on the first of several PRs.

The pack hook changes from guessing to giving facts. `NeoTodoPack.plan?(todo)` is replaced
by `planFacts?(todo): Promise<string | null>`. Its text is appended to the checker's
brief, so the daemon still writes the brief.

The coding pack supplies:

- the plan's linked GitHub epic, if its artifacts name one, with its child issues;
- each step's check.

The tool text for coding plan steps says: a step that spans PRs uses
`check: issue_closed` on its issue, and its PRs reference the issue until the last one
closes it. `issue_closed` already exists (`codingIssueCheck`).

Core still never names a pack or a PR.

### 4. Drop the path rule

The coding `todos.plan` hook and its `docs/design/**` read are deleted. So are
`neoPackPlan`, `neoPackPlanIds` and the `packPlan` argument they feed through:

- `todo-runner.ts`;
- `neo-todo-runner-state.ts`;
- `todo-mutation-operation.ts`;
- `question-operations.ts`;
- `intake.ts`.

A plan is what Neo declared and the checker confirmed.

## Pipelines and pure functions

| Pipeline (effects at its edges) | Pure decision inside |
|---|---|
| `neo.workerQuestionReport` (existing): reads the doer role, writes `remaining_json` | `planNeoRemainingRecord` |
| `neo.todo.recompute-committed` and `recompute` (existing): read the todo, commit state, send the ask or continue message, then record `asked` only after a delivered send | `neoRemainingKey`, `neoDoneByDoer`, then `neoPlanRefusal` |
| `neo.ask.propose` and `neo.todo.add` (existing): validate drafts | the required `plan` and `sourcePlan`; `plan_todo_missing` |
| plan-check start (`preparePlanCheck`, existing): reads the pack's `planFacts` | `neoPlanCheckBrief` |

No decision reads the clock or the database. `now`, the roles, the family and the cards
come in as inputs.

## Old todos

The migration adds `remaining_json TEXT`. It fills only that column with
`{"legacy":true}` on existing rows, in one `UPDATE`, as todo-kinds did for
`plan_check_json`. A legacy todo closes on its check as today. A required `plan` changes
inputs only, so stored rows are not touched.

## Change plan

Five PRs from `dev`, failing tests first, each building and passing alone.

1. **Record.**
   - The column and its migration.
   - `remaining` on `message.send`.
   - The recording step in `neo.workerQuestionReport` and `planNeoRemainingRecord`.
   - An end-to-end test: a worker's `message.send` with `remaining` lands in
     `remaining_json`, and a non-doer's report does not.

   Nothing reads the column yet.
2. **Decide.** `neoDoneByDoer` in `recompute`, with its ask and continue messages and the
   `message.send` tool text. Every new todo with a doer is asked when its check passes, so
   none is stranded: no report needs to exist before the question is sent.
3. **Required plan.**
   - `plan` moves to `TodoDraft` as a required boolean.
   - `sourcePlan` on `neo.ask.propose`, required and nullable, with the `plan_todo_missing` admission.
   - The proposal card shows both.
   - The tool text from section 2.
4. **Checker.** The step-coverage rule in `neoPlanCheckBrief`, `planFacts` in the pack
   contract, and the coding pack's epic and check facts.
5. **Delete.** The coding `todos.plan` hook, `neoPackPlan`, `neoPackPlanIds` and the
   `packPlan` plumbing.

## Acceptance

One integration case per row. The first case replays the incident and must fail on `dev`.

| Case | Expected |
|---|---|
| a lane todo whose check is its first PR; the PR merges | the doer is asked; the todo stays open |
| the doer answers `remaining: ["next PR"]` | the todo stays `doing`; the doer gets "continue with: next PR" |
| the doer later answers `remaining: []` | done |
| the todo has another, unrelated dependent | no effect: done still waits for the doer's `[]` |
| a report sent before the check passed | does not count; the doer is asked again |
| asked, and the doer never answers | `remaining_unreported`; Neo is woken |
| a `remaining` report from a session that is not the doer | not recorded |
| a Neo-done or `human_confirmed` todo with no doer | done on its check, as today |
| a legacy todo | done on its check, as today |
| Neo edits the instruction to hand part of the work elsewhere | the doer is asked again against the new text |
| a `[]` report recorded, then the instruction or done-when is edited before recompute | the stale report does not close the todo; the doer is asked again |
| the ask send fails | no `asked` is recorded; the next recompute sends it again and the todo is not stranded |
| the daemon stops after a delivered ask, before `asked` is written | after restart the doer is asked again; its latest report decides |
| the doer answers `[]` while work remains | done: accepted limit, as with a passing check |
| `neo.ask.propose` or `neo.todo.add` without `plan`, or `neo.ask.propose` without `sourcePlan` | refused by the schema |
| `neo.ask.propose` with `sourcePlan` and no plan draft, or a draft not `after` it | refused with `plan_todo_missing` |
| a proposal card | shows the source plan or "no source plan", and each draft's `plan` |
| `sourcePlan: null` and every draft `plan: false` for a prose-only plan | accepted as stated; each lane still asks its doer under section 1 |
| an ask carrying out an outside plan, with a plan todo and lane steps | the lanes wait for the plan's check and sign-off |
| a plan whose step checks the first of several PRs | the checker fails it; no check is recorded |
| a coding plan linked to an epic | the checker's brief lists the epic's child issues |
| a PR that changes `docs/design/**` on a todo marked `plan: false` | not a plan; section 1 still applies |
