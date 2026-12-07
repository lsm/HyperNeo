# One sign-off card for a plan

Status: proposal for human review. Refs lsm/HyperNeo#12600. Design only; no code in this
PR. Paths without a prefix are under `packages/daemon/src/lib/neo/`. Builds on
[todo-kinds](todo-kinds.md) and [plan-steps-finished](plan-steps-finished.md); their plan
rule (steps, check by another session, human sign-off) stays.

## Why

A design PR is a plan todo whose check is `pr_merged` (`packs/coding/todo-prs.ts`,
`completesStandalonePlan`). Today it reaches the human twice:

1. Neo writes a "sign and merge" card by hand. It has no action; after the answer, Neo
   itself removes `human-merge` with `neo.coding.merge.human`.
2. After the merge, Neo adds the steps, starts a checker with `work.start checkPlan:true`,
   and writes a second card with `neo.question.ask signoff:true` (cause `plan-signoff`).

So the steps are built after the design merged, and every link after the merge depends on
a model turn. When one breaks, an approved design has no one working on it. Two breaks
seen in practice:

- The checker ended its turn without a verdict. It is recorded with role `check`
  (`drivers/work-operations.ts`), but nothing reads that role, so no one noticed.
- Attention reported the plan todo as `no_worker` ("ready, the daemon cannot start it")
  every few minutes for hours. `nextStepOwner` (`attention/owner.ts`) returns `no_worker`
  for a todo with no target before it looks at the plan gap.

## Principle

The daemon and the coding pack drive every step through superpipe pipelines: pure
decisions in the middle, reads and effects at the ends. The model does only what needs
judgement:

- write the design;
- write the steps from the design;
- check the steps, from another session on another model when one is usable;
- fix the steps when the check fails.

Deciding when the design is ready, starting and watching the checker, writing and posting
the card, merging, and starting the steps are daemon work.

## The flow

| Phase | Who | Done when |
|---|---|---|
| 1. Design ready | pack fact | the PR passes every daemon-merge gate except human sign-off |
| 2. Steps | Neo (model) | the plan todo has live steps |
| 3. Check | daemon starts, checker (model) answers | a current `pass` verdict covers exactly the steps |
| 4. Card | daemon | one `plan-signoff` card names the PR, its head and the steps |
| 5. Sign | human | the card is answered; the daemon merges; steps start |

### 1. Design ready comes from the repository's own merge settings

`decideCodingDaemonMerge` (`packs/coding/daemon-merge-gates.ts`) already holds the user's
conditions: CI, resolved threads, the review bot's approval at head (`mergePolicy`,
`reviewBot`), cross-model review (`crossModelReview`) and the linked issue. Each is a
repository preference (`packs/coding/pack.ts`), so another user's repository brings its
own.

A new pure `codingSignoffReady(facts, policy)` runs the same gates and answers `ready`
when the only reason left is `needs_human_signoff`, otherwise the first other reason.
Nothing is hardcoded and no fact is stored twice; it reads the merge facts the sweep
already keeps. The pack exposes it to core through a new optional hook
`todos.planReady(todo): Promise<{ ready: true; head: string } | { reason: string } | null>`,
so core stays domain-agnostic.

Steps may be written before the design is ready; readiness gates only the check and the
card, because a design still under review can still change.

### 2. Steps: the one model step Neo is woken for

`nextStepOwner` asks the plan gap before `no_worker`. For a plan todo it returns:

- `plan_steps_missing` (owner Neo) when there are no live steps;
- owner `pack` with the readiness reason while the design is not ready;
- owner `daemon` while the check runs or the card is being posted;
- owner `human` while the card is open;
- `plan_check_failed` or `plan_check_silent` (owner Neo) as below.

So Neo is woken with the real gap, and only when it has something to do.

### 3. The daemon starts and watches the checker

A new pipeline `neo.plan.check` runs in the todo runner when the design is ready, the
steps are live and there is no current check (`currentPlanCheck` in `todo-follow-up.ts`).
It starts the checker itself through the same `work.start` path with role `check`, the
existing brief (`neoPlanCheckBrief` plus pack `planFacts`) and the existing model rule
(`decidePlanCheck`: not the doer, another model when one is usable). Verdicts keep
arriving through `message.send` with `check` as today.

Supervision reads the `check` role that is already recorded:

- the checker's turn ended with no current verdict → the daemon asks it once more through
  the continue path (`neo.todo.continue`);
- it ends silent again, or the session is gone → `plan_check_silent` to Neo with the
  session ref;
- verdict `fail` → `plan_check_failed` to Neo with the checker's notes. Neo fixes the
  steps; a changed step set makes the check stale and phase 3 runs again.

### 4. The daemon posts the one card

A new pipeline `neo.plan.signoff-card` posts the card when the design is ready at head
`H`, the steps are live and the check is current. Neo does not write it:

- cause `plan-signoff`, `todoId` the plan todo, `todos` the step ids, the PR as artifact;
- text built from facts: the design PR title, the step titles in order, and what the
  answer does ("Sign: the design merges and these steps start");
- one option, like today's sign-off card, so `neoPlanRefusal` accepts it unchanged.

The card records what it signs in a new `neo_questions.subject_json` column,
`{ pr, head }`. That is the one new fact: which head the human signed. The migration adds
the column only.

The card is retired by `planNeoQuestionPrune` (`todo-start-gate.ts`) when the steps change,
as today, and now also when the PR head is no longer `H`. Phases 1–4 then run again.

`neo.question.ask` refuses a button-only card that links a plan todo's open PR, with
`plan_signoff_is_daemon_owned`, so the hand-written merge card cannot come back.

### 5. Signing is the merge consent

`requireNoSignoff` in `decideCodingDaemonMerge` passes when an answered `plan-signoff`
card's subject is this PR at this head. The merge facts reader reads it from
`neo_questions`. The `human-merge` label and path rules stay as they are; no one edits a
label, and no model turn runs. The daemon merge sweep merges, the `pr_merged` check
passes, `neoPlanRefusal` finds the steps, the check and the signature, the plan todo is
done, and the steps start through the existing start gate.

Nothing after the signature needs Neo or the human.

## Limits

- A signature binds one head. If the branch must be updated after signing (the base moved
  and the repository requires an up-to-date branch), the new head needs a new card. The
  daemon merges right after the answer, so this is rare; binding to the design files'
  content instead is left for later if it shows up.
- A non-plan PR that needs human sign-off keeps today's path.

## Slices

Each slice is one PR off `dev`, within the production budget, with its tests.

1. Pin: tests for `nextStepOwner` on a plan todo and for `requireNoSignoff`.
2. Owner: plan gaps before `no_worker` (`attention/owner.ts`).
3. Build: `codingSignoffReady` and the `todos.planReady` hook; reachable, not wired.
4. Wire: phase 1 into the owner and the runner.
5. Checker: `neo.plan.check` start and supervision.
6. Card: `subject_json`, `neo.plan.signoff-card`, head prune.
7. Merge consent: `requireNoSignoff` reads the signed subject.
8. Refuse hand-written merge cards for plan PRs; update the `plan_check_missing` text and
   Neo's tool descriptions.
9. Delete: `checkPlan` on Neo's `work.start` once no caller needs it.
