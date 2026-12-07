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
  (`packages/daemon/src/lib/drivers/work-operations.ts`), but nothing reads that role, so no one noticed.
- Attention reported the plan todo as `no_worker` ("ready, the daemon cannot start it")
  every few minutes for hours. `nextStepOwner` (`attention/owner.ts`) returns `no_worker`
  for a todo with no target, before it even reads the todo's blocker, and it never asks
  the plan gap at all.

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

## Two bindings

Every check, card and signature is bound to two values, and is current only while both
still match:

- **Design revision.** An opaque string owned by the pack. For the coding pack it is the
  design PR's head SHA. Core compares it for equality and never reads it.
- **Steps fingerprint.** A hash computed in core by the pure `neoPlanFingerprint(steps)`.
  It covers each live step's id, title, instruction, done-when, check and dependencies,
  in id order. Any edit to a step changes it; so do an added or removed step.

Today `currentPlanCheck` and `samePlanSteps` compare only step ids. They gain the
fingerprint and revision comparison; matching step ids alone no longer count.

## Pack boundary

Core knows plans, steps, checks and cards. The coding pack knows PRs, heads and merges.
A new optional pack hook carries all of it:

- `todos.plan.ready(todo)` returns `{ ready: true, revision }` or `{ reason }`.
- `todos.plan.consentNeeded(todo)` says whether the pack holds this todo's merge until
  core reports consent.

Core exposes the reverse read as one pure decision, `neoPlanConsent(facts, revision)`.
It answers `consented` only when all of these hold at the time of the read:

- the plan todo is active;
- its live steps hash to the fingerprint the card names;
- the recorded check is `pass` for that revision and fingerprint;
- the card was answered with a human button press (below), for that revision and
  fingerprint, and was still open when answered.

The pack never reads core tables or card fields; it asks this decision with its own
revision. PR URLs and heads never enter core.

## The flow

| Phase | Who | Current when |
|---|---|---|
| 0. Hold | pack | always, for a plan todo's PR |
| 1. Design ready | pack | every merge prerequisite except consent passes at revision `R` |
| 2. Steps | Neo (model) | the plan todo has live steps |
| 3. Check | daemon starts, checker (model) answers | one attempt for `R` and the fingerprint has a verdict |
| 4. Card | daemon | one button-only card names `R`, the fingerprint and the step ids |
| 5. Sign | human | a button answer; the pack merges at `R`; steps start |

### 0. A plan's PR never merges without consent

A new gate `requirePlanConsent` in `decideCodingDaemonMerge`
(`packs/coding/daemon-merge-gates.ts`) holds any PR that belongs to a todo for which
`consentNeeded` is true, whatever the repository's merge policy. Today a repository with
no human sign-off rule would merge a design PR as soon as the bot approves; the hold stops
that. It skips with `plan_consent_required` until `neoPlanConsent` answers `consented` for
the PR's head. It replaces `requireNoSignoff` for these PRs only; other PRs keep today's
gates.

### 1. Design ready means every other prerequisite passes

The pack runs the same merge decision with the consent gate treated as passed, in the
same order, after the same sweep admission (`packs/coding/daemon-merge-sweep.ts`): open,
CI, resolved threads, commit readiness, review bot at head, cross-model review, linked
issue. Only a `merge` result is `ready`, with `revision` the head that result names. Any
other result is the reason. This is one pipeline with one flag input, not a second copy
of the gates, so the two can never drift. The conditions are the repository's own
preferences (`packs/coding/pack.ts`), so another user's repository brings its own.

Steps may be written before the design is ready; readiness gates only the check and the
card.

### 2. Steps: the one step Neo is woken for

`nextStepOwner` (`attention/owner.ts`) asks the plan gap before `no_worker`. For a plan
todo it returns:

- `plan_steps_missing` (owner Neo) when there are no live steps;
- owner `pack` with the readiness reason while the design is not ready;
- owner `daemon` while a check attempt runs or the card is being posted;
- owner `human` while the card is open;
- `plan_check_failed` or `plan_check_silent` (owner Neo) after a terminal attempt.

### 3. One durable check attempt per revision and fingerprint

The attempt is recorded once, in `neo_todos.plan_check_json`, which today holds only a
pass (`neo-plan-check-worker.ts`). It becomes:

`{ attempt: { key, session, startedAt, nudgedAt, outcome, notes, at } }`

- `key` is `revision + fingerprint`.
- `outcome` is `null` while running, then `pass`, `fail` or `silent`.
- `notes` is the checker's text for a fail.

A new pipeline `neo.plan.check` in the todo runner decides with a pure
`planNeoCheckAttempt(facts)`:

| Facts | Decision |
|---|---|
| not ready, or no steps | nothing |
| no attempt, or its `key` is stale | start |
| attempt running, the checker's turn is live | nothing |
| attempt running, turn ended, no verdict, not nudged | nudge once |
| attempt running, turn ended again or session gone | record `silent` |
| outcome recorded | nothing |

Start is idempotent. The work session's idempotency key is derived from the todo id and
`key`, and the attempt row is written in the same transaction that records the start
receipt. After a daemon restart the runner reads the attempt and the session's status;
it never starts a second checker for the same `key`. The checker starts through the same
`work.start` path with role `check`, the existing brief (`neoPlanCheckBrief` with pack
`planFacts`) and the existing model rule (`decidePlanCheck`).

Verdicts arrive through `message.send` with `check`, as today. `neo.workerQuestionReport`
(`service.ts`) today records only `pass`; it records `fail` too, with the report text as
`notes`, and only from the attempt's session for the current `key`.

A terminal `fail` or `silent` wakes Neo once, through the owner reasons above. No new
attempt starts until the revision or the fingerprint changes, which Neo's step fix does.

### 4. The daemon posts one button-only card

A new pipeline `neo.plan.signoff-card` posts the card when the design is ready at `R`,
the steps are live and the attempt for `R` and the fingerprint passed. Neo does not write
it:

- cause `plan-signoff`, `todoId` the plan todo, `todos` the step ids;
- text built from facts: the step titles in order, and what the answer does ("Sign: the
  design merges and these steps start"); the pack adds its own line and link through
  `planFacts`;
- one option, as today's sign-off card has.

The card stores its binding in a new `neo_questions.subject_json` column,
`{ revision, fingerprint }`. The migration adds the column only.

The card is button-only. `buttonOnlyCard` covers cause `plan-signoff`, so
`neo.question.recordReply` refuses it and `neo.question.retire` already refuses it. A
button answer is recorded only through `neo.question.answer` from the local web UI with
`answeredBy: 'button'`. `neoPlanRefusal` and `neoPlanConsent` require
`answeredBy === 'button'` for a card with a subject.

`planNeoQuestionPrune` (`todo-start-gate.ts`) retires an open card when its revision or
fingerprint is stale. `neo.question.ask` refuses a button-only card that names a plan
todo for which `consentNeeded` is true, with `plan_signoff_is_daemon_owned`, so a
hand-written merge card cannot come back.

### 5. Signing is the merge consent, checked again at the merge

The consent gate calls `neoPlanConsent` in every merge attempt, with the head that attempt
read. So an answered card stops counting the moment the todo is removed, a step changes,
the check goes stale or the head moves; pruning is not needed to revoke it.

The race boundary is the merge call. The attempt reads the plan facts and the head, decides,
and merges with `--match-head-commit` (`daemon-merge-attempt.ts`). A new head after the read
fails that call. A step edit between the read and the merge is not covered; the card keeps
the signed step ids and fingerprint, so the record shows exactly what was signed, and the
edit is an ordinary step edit after merge.

After the merge, the `pr_merged` check passes, `neoPlanRefusal` finds the steps, the
current check and the button signature, the plan todo is done, and the steps start
through the existing start gate. Nothing after the signature needs Neo or the human.

## Limits

- A signature binds one revision. If the branch must be updated after signing, the new
  head needs a new check and card. The daemon merges right after the answer, so this is
  rare.
- A non-plan PR that needs human sign-off keeps today's path.

## Slices

Each slice is one PR off `dev`, within the production budget, with its tests. Nothing
changes behaviour until slice 8, and every slice before it builds and runs alone.

1. Pin: tests for `nextStepOwner` on a plan todo, `requireNoSignoff`, and today's
   pass-only plan check record.
2. Owner: plan gaps before `no_worker` (`attention/owner.ts`). Safe alone: it only
   changes the reason Neo is told.
3. Build: `neoPlanFingerprint` and revision-aware `currentPlanCheck` and `samePlanSteps`,
   with an empty revision until a pack supplies one. Unwired.
4. Build: the pack hooks and `neoPlanConsent`. Unwired.
5. Build: the attempt record, fail recording and `planNeoCheckAttempt`. Unwired.
6. Build: `subject_json`, the card pipeline, button-only enforcement and head prune. Unwired.
7. Build: `requirePlanConsent` and the readiness flag in the merge pipeline. Unwired.
8. Wire: one coding preference, `planSignoff: 'card' | 'legacy'`, default `legacy`. With
   `card`, the hold, the checker, the card and the consent gate turn on together for that
   repository, so no repository runs a hold without a card or a card without a hold.
9. Default: `card` for every repository; refuse hand-written merge cards for plan PRs;
   update the `plan_check_missing` text and Neo's tool descriptions.
10. Delete: the `legacy` value and `checkPlan` on Neo's `work.start`.
