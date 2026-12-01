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
3. **The check closed each lane.** When the PR merged, the runner's
   `neo.todo.recompute-committed` (`todo-runner.ts`) committed done through
   `recompute` (`storage/repositories/neo-todo-runner-state.ts`). That runs
   `neoPlanRefusal` only for a plan, so nothing was refused.
4. **The worker's "next PR" was free text.** A worker's closing turn becomes `todo.report`
   (`planNeoTodoSettled`, `todo-runner.ts`), and no decision reads it. One worker ended
   with "the next PR is the run loop itself" and then went idle.
5. **Nothing was left to wake anyone.** `neoAskPlanGap` and the attention sweep
   (`attention/sweep.ts`) look only at plan or `producesFollowUp` todos. The ask stayed
   open with no live todo for the remaining lanes.

The todo-kinds rule was sound but never reached. The fix makes the plan decision
mandatory, gives the doer a structured way to say work remains, and makes a plan step's
done condition cover the whole step.

## The design

### 1. Every todo says whether it is a plan

`plan` moves from `Add` to `TodoDraft` as a required boolean with no default, so both
`neo.todo.add` and every `neo.ask.propose` draft must state it. The tool text says:

- A todo that writes a design or a work plan is a plan.
- An ask that carries out a plan written elsewhere starts with a plan todo. Its evidence
  is that plan, and the lanes are its steps (`after: [plan]`). The plan still needs its
  steps, check and sign-off, so the steps are checked against the plan before work starts.

The stored column and every todo-kinds rule are unchanged. Only the input becomes
required. A wrong `false` is caught by section 2.

### 2. The doer reports remaining work, and done waits for it

`message.send` gains `remaining: string[]`, valid with `kind: 'done'`. It lists work the
doer knows is left, and an empty list means nothing is left. The worker's opening brief
asks for it on every done report.

A new pipeline, `neo.todo.remainingReport`, records it:

1. Read the sender's `do` role from `neo_todo_roles`, the same lookup as the plan check's
   `doer`.
2. Run the pure `planNeoRemainingRecord(todo, sender, report, now)`, which drops a report
   from a session that is not the todo's doer.
3. Write `neo_todos.remaining_json = { at, session, items }`.

One pure function decides:
`neoRemainingRefusal({ todo, remaining, liveDependents })`. It returns the first unmet
item or null:

| Fact | Refusal |
|---|---|
| the todo has a doer session, and no `remaining` recorded at or after `started_at` | `remaining_unreported: ask the doer what is left` |
| `items.length` is greater than the number of live todos that depend on it | `remaining_unfiled: file each remaining item with after: [this todo]` |

`neoPlanRefusal`'s facts gain `remaining`, and it calls `neoRemainingRefusal` before the
plan items for every todo, plan or not. So every call site in the todo-kinds table applies
it without new wiring:

- the runner's automatic done;
- `neo.todo.done` and edit;
- `neo.ask.settle`;
- the settle sweep;
- the follow-up wake.

On a refusal the runner does what it does today for a plan: it leaves the todo open with
the reason and wakes Neo. A todo with no doer session is exempt: a Neo-done todo, or one
closed by `human_confirmed` or an evidence check.

Counting is coarse on purpose. It catches "left work, filed nothing", which is this
incident. For a plan, the check in section 3 judges content.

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
| `neo.todo.remainingReport` (new): read doer role, write `remaining_json` | `planNeoRemainingRecord` |
| `neo.todo.recompute-committed` and `recompute` (existing): read family, commit state | `neoPlanRefusal`, now calling `neoRemainingRefusal` |
| `neo.todo.add` and `neo.ask.propose` (existing): schema only | none new |
| plan-check start (`preparePlanCheck`, existing): read pack `planFacts` | `neoPlanCheckBrief` |

No decision reads the clock or the database. `now`, the roles, the family and the cards
come in as inputs.

## Old todos

The migration adds `remaining_json TEXT`. It fills only that column with
`{"legacy":true}` on existing rows, in one `UPDATE`, as todo-kinds did for
`plan_check_json`. A legacy todo skips `neoRemainingRefusal`. A required `plan` changes
inputs only, so stored rows are not touched.

## Change plan

Five PRs from `dev`, failing tests first, each building and passing alone.

1. **Build.** The column and migration, `remaining` on `message.send`, the
   `neo.todo.remainingReport` pipeline and `neoRemainingRefusal`. Nothing reads the
   column yet.
2. **Wire.**
   - `neoPlanRefusal` calls `neoRemainingRefusal`.
   - The opening brief asks for `remaining`.
   - The `message.send` tool text describes it.
3. **Required plan.** `plan` moves to `TodoDraft` as a required boolean, with the tool text
   from section 1.
4. **Checker.** The step-coverage rule in `neoPlanCheckBrief`, `planFacts` in the pack
   contract, and the coding pack's epic and check facts.
5. **Delete.** The coding `todos.plan` hook, `neoPackPlan`, `neoPackPlanIds` and the
   `packPlan` plumbing.

## Acceptance

One integration case per row. The first case replays the incident and must fail on `dev`.

| Case | Expected |
|---|---|
| an ask whose lane todo checks its first PR; the doer reports `remaining: ["next PR"]`; the PR merges | todo stays open with `remaining_unfiled`; Neo is woken |
| the same, after Neo files a todo `after` the lane | the lane closes done |
| check passes, the doer never sent `remaining` since it started | `remaining_unreported`; Neo is woken |
| the doer reports `remaining: []` | done as today |
| a `remaining` report from a session that is not the doer | not recorded |
| a report recorded before a restart of the todo | does not count |
| a Neo-done or `human_confirmed` todo with no doer | not refused |
| `neo.ask.propose` or `neo.todo.add` without `plan` | refused by the schema |
| an ask that carries out an outside plan, filed with a plan todo and lane steps | the lanes wait for the plan's check and sign-off |
| a plan whose step checks the first of several PRs | checker fails it; no check recorded |
| a coding plan linked to an epic | the checker's brief lists the epic's child issues |
| a PR that changes `docs/design/**` on a todo marked `plan: false` | not a plan; section 2 still applies |
| a legacy todo | old rules only |
