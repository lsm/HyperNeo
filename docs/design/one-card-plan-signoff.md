# One sign-off card for a plan

Status: proposal for human review. Refs lsm/HyperNeo#12600. Design only; no code in this
PR. Paths without a prefix are under `packages/daemon/src/lib/neo/`. Builds on
[todo-kinds](todo-kinds.md) and [plan-steps-finished](plan-steps-finished.md); their plan
rule (steps, check by another session, human sign-off) stays. It also builds on two open
PRs and replaces one issue:

- lsm/HyperNeo#12598 adds a plan's delivery scope (`design` or `implementation`) and
  refuses to settle an implementation plan with no step after it. This design keeps that
  guard and reads the scope.
- lsm/HyperNeo#12587 lets the coding pack own merge cards through `cardPolicy`, with the PR
  and its exact head in the card's `retireWhen`. This design posts the plan card through
  that policy instead of a second PR-identity mechanism.
- lsm/HyperNeo#12599 (queue one planning step after design approval) becomes phase 2
  below, ordered before the single sign-off instead of after it.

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
- write the steps from the design, in one durable breakdown job;
- check the steps, from another session on another model when one is usable;
- fix the steps when the check fails.

Deciding when the design is ready, starting and watching the checker, writing and posting
the card, merging, and starting the steps are daemon work.

## Two bindings

Every check, card and signature is bound to two values, and is current only while both
still match:

- **Design revision.** An opaque string owned by the pack. For the coding pack it is the
  design PR's head SHA. Core compares it for equality and never reads it.
- **Steps fingerprint.** Computed in core by the pure `neoPlanFingerprint(steps)`. Each
  live step gets its own hash over its id, title, instruction, done-when, check and
  dependencies; the fingerprint hashes the per-step hashes in id order, together with the
  plan's delivery scope. Any edit to a step changes it; so do an added or removed step
  and a scope change.

Today `currentPlanCheck` and `samePlanSteps` compare only step ids. They gain the
fingerprint and revision comparison; matching step ids alone no longer count for a check
or card that carries them. A check row written before this change has today's shape,
`{ session, model, stepIds, anotherModelUsable }` (`neo-plan-check-worker.ts`), with no
revision or fingerprint. Like cards without a subject, it keeps today's rule: it counts
while its step ids match, until the steps change. So plans already between check and
sign-off need no extra check.

## Pack boundary

Core knows plans, steps, checks and cards. The coding pack knows PRs, heads and merges.
A new optional pack hook carries all of it:

- `todos.plan.ready(todo)` returns `{ ready: true, revision }` or `{ reason }`.
- `todos.plan.consentNeeded(todo)` says whether the pack holds this todo's merge until
  core reports consent.

Core exposes the reverse read as one pure decision, `neoPlanConsent(facts, revision)`.
It answers `consented` only when all of these hold at the time of the read:

- the plan todo is active;
- its scope and live steps hash to the fingerprint the card names;
- the card was answered with a human button press (below), for that revision and
  fingerprint, and was still open when answered;
- by scope:
  - `implementation`: there is at least one live step, and the recorded check is `pass`
    for that revision and fingerprint;
  - `design`: there are no live steps and the card's subject says scope `design`. No check
    is needed, because there is nothing to check.

A scope change changes the fingerprint, so it invalidates the card and any check.

The pack never reads core tables or card fields; it asks this decision with its own
revision. PR URLs and heads never enter core.

## The flow

| Phase | Who | Current when |
|---|---|---|
| 0. Hold | pack | always, for a plan todo's PR |
| 1. Design ready | pack | every merge prerequisite except consent passes at revision `R` |
| 2. Steps | daemon queues one breakdown job, its worker (model) writes the steps | the plan todo has live steps, or its scope is `design` |
| 3. Check | daemon starts, checker (model) answers | one attempt for `R` and the fingerprint has a verdict |
| 4. Card | daemon | one button-only card names `R`, the fingerprint and the step ids |
| 5. Sign | human | a button answer; the pack merges at `R`; steps start |

### 0. A plan's PR never merges without consent

A new gate `requirePlanConsent` in `decideCodingDaemonMerge`
(`packs/coding/daemon-merge-gates.ts`) holds any PR that belongs to a todo for which
`consentNeeded` is true, whatever the repository's merge policy. Today a repository with
no human sign-off rule would merge a design PR as soon as the bot approves; the hold stops
that. It skips with `plan_consent_required` until `neoPlanConsent` answers `consented` for
the PR's head. It is added; no existing gate is removed or replaced.

Consent satisfies only the human sign-off that `requireNoSignoff` asks for by path or
label. Every other gate keeps its meaning:

| Repository policy | What the card says | Who merges |
|---|---|---|
| `mergeBy: daemon`, `mergePolicy` `review_bot` or `ci_only`, required checks present | "Sign: the daemon merges and these steps start" | the daemon sweep |
| `mergePolicy: human`, `mergeBy` not `daemon`, or no required checks without `allowNoChecksMerge` (`codingNoChecksNeedsHuman`) | "Sign: then merge the PR yourself; these steps start after it merges" | the human, as today |

The pack picks the row from the same policy the sweep reads, so a card never promises a
daemon merge the sweep would refuse. In the second row `decideCodingHumanHandoff` keeps
sending its manual-merge note, and the steps still start only through the consent below.

### 1. Design ready means every other prerequisite passes

The pack runs the same merge decision with the consent gate treated as passed (and, for
the second policy row, with `requireDaemon` and the human-merge checks treated as the
human's), in the same order, after the same sweep admission (`packs/coding/daemon-merge-sweep.ts`): open,
CI, resolved threads, commit readiness, review bot at head, cross-model review, linked
issue. Only a `merge` result is `ready`, with `revision` the head that result names. Any
other result is the reason. This is one pipeline with one flag input, not a second copy
of the gates, so the two can never drift. The conditions are the repository's own
preferences (`packs/coding/pack.ts`), so another user's repository brings its own.

Once the PR has merged, `plan.ready` answers `ready` with `revision` the head it merged
at, which the pack already records (`pack_coding_daemon_merges.head` for a daemon merge,
the PR ledger's head for a human merge). This only serves today's post-merge order while
slices 3 and 4 run before slice 5.

Steps may be written before the design is ready; readiness gates only the check and the
card.

### 2. Steps: one durable breakdown job

When the design is ready at `R`, the scope is `implementation` and the plan has no live
steps, the runner adds exactly one breakdown todo. Its id is derived from the plan todo
id and `R` (`neoDerivedId`), so a replay or restart finds the same todo instead of adding
a second. If steps already exist, no job is added and they are reused.

The breakdown todo must run while the plan is still open, so it is **not** `after` the
plan todo; that would wait for the plan to finish, which waits for the merge, which waits
for the sign-off, which waits for the steps. Instead it records its purpose in a new
`neo_todos.breakdown_json` column, `{ planId, revision }`, and nothing else links it:

- It is not a plan step. `livePlanSteps` counts only todos whose `after` names the plan,
  so the breakdown todo is outside the fingerprint, the check, the card and the
  successor test of lsm/HyperNeo#12598.
- Its start gate is readiness: it starts, through the existing scheduler, only while
  `plan.ready` returns `R`. When the ready revision changes, the runner removes the old
  breakdown todo (stopping its worker if it started) in the same pass that adds the one
  for the new revision, so at most one breakdown todo is live per plan. It also removes it
  when the plan todo is removed, done or failed, or `plan.ready` answers a terminal
  reason such as a closed PR, so a breakdown todo never outlives its plan.
- On an ask with a source plan, `neoSourcePlanRefusal` (`source-plan.ts`) requires every
  live todo but the plan to list the plan in `after`. It exempts a todo with
  `breakdown_json`, which is the one todo that must not wait for the plan.

Its worker reads the design at `R` and reports the steps through `message.send` with
`steps: [{ title, instruction, doneWhen, workKind, check, after }]`, the same way a checker reports
`check`. The daemon validates the list (non-empty, dependencies inside the list, no
cycle). It refuses a report whose `revision` is no longer the plan's ready revision, from
a breakdown todo that is no longer live, or for a plan that already has live steps. It
adds each step after the plan todo through the same storage path as `neo.todo.add`, in
one transaction with the breakdown todo's done. Only these output steps depend on the
plan. A refused list returns the reason to the worker. Neo is not involved.

A plan whose scope is `design` has nothing to build. It skips phases 2 and 3: the card is
posted at readiness with an empty step list, says that nothing is built after the merge,
and binds the fingerprint of zero steps. So a design-only deliverable can never wait for
steps that will not come. The scope itself is set as lsm/HyperNeo#12598 defines.

`nextStepOwner` (`attention/owner.ts`) asks the plan gap before `no_worker`. For a plan
todo it returns:

- owner `daemon` while the breakdown todo is queued or running, and its usual owner
  reasons (`idle_worker`, `failed`) when it stalls;
- owner `pack` with the readiness reason while the design is not ready;
- owner `daemon` while a check attempt runs or the card is being posted;
- owner `human` while the card is open;
- `plan_check_failed` or `plan_check_silent` (owner Neo) after a terminal attempt.

### 3. One durable check attempt per revision and fingerprint

The attempt is recorded once, in `neo_todos.plan_check_json`, which today holds only a
pass (`neo-plan-check-worker.ts`). It becomes:

`{ attempt: { id, n, key, startedAt, outcome, notes, at } }`

- `id` is a fresh random id per attempt; `n` counts attempts for the same `key`.
- `key` is `revision + fingerprint`.
- `outcome` is `null` while open, then `pass`, `fail` or `silent`.
- `notes` is the checker's text for a fail, or why the attempt went silent.

**The verdict is tied to the attempt, not to a session.** The checker's brief carries the
attempt id, and its report carries it back: `check: { verdict, stepIds, attempt }`. The
daemon accepts the first report that names the open attempt of the current `key`, from a
session that is neither the doer nor Neo, with the existing model rule
(`decidePlanCheck`, using the reporting session's recorded model). It writes the outcome
with a compare-and-set on `outcome IS NULL`, so exactly one verdict counts per attempt.
Reports for a closed or stale attempt are refused. So the daemon never needs to know
which session it started before a verdict can count: a fast checker that reports before
`work.start` returns is accepted, and after a crash nothing has to be found or adopted.

A new pipeline `neo.plan.check` in the todo runner decides with a pure
`planNeoCheckAttempt(facts)`:

| Facts | Decision |
|---|---|
| not ready, or no steps | nothing |
| no attempt, or its `key` is stale | write the attempt, then start one checker |
| attempt open, no verdict, past the attempt deadline | record `silent` |
| otherwise | nothing |

The runner starts a checker only right after writing a new attempt, in the same pass.
After a restart, an open attempt is never started again, whatever `work.start` returned or
whether it returned at all; an uncertain start either produces a verdict or runs into
the deadline. A stray duplicate checker can only report into an attempt that already has
its one verdict, or a stale one, and is refused. The deadline is a new constant,
`NEO_PLAN_CHECK_DEADLINE_MS`, 30 minutes from `startedAt`; a check that needs longer goes
`silent` and is retried with `neo.plan.recheck`.

The checker starts through the same `work.start` path with role `check` and the existing
brief (`neoPlanCheckBrief` with pack `planFacts`).
`neo.workerQuestionReport` (`service.ts`) today records only `pass`; it records `fail`
too, with the report text as `notes`.

A terminal outcome wakes Neo once, through the owner reasons above. The runner never
retries on its own, so a failing model cannot loop. Two paths lead to a new attempt:

- the revision or the fingerprint changes, which Neo's step fix does;
- `neo.plan.recheck {todoId, reason}`, for a transient failure (crash, model unavailable,
  lost delivery). It is allowed only when the current attempt is terminal and refused
  while one is open. It writes a new attempt with `n + 1` and the reason, so every retry
  is on record, and starts its checker in the same pass, through the same pipeline as
  the runner.

### 4. The daemon posts one button-only card

A new pipeline `neo.plan.signoff-card` posts the card when the design is ready at `R`,
the steps are live and the attempt for `R` and the fingerprint passed (or, for a
design-scoped plan, at readiness). Neo does not write it. The card goes through the
coding pack's `cardPolicy` from lsm/HyperNeo#12587, which supplies the PR and exact head
in `retireWhen`; core adds the plan fields:

- cause `plan-signoff`, `todoId` the plan todo, `todos` the step ids;
- text built from facts: the step titles in order, and what the answer does (the policy
  row in phase 0); the pack adds its own line and link through `planFacts`;
- `document`, the card's existing full-detail field: every step's title, instruction,
  done-when, check and dependencies, rendered from the same rows the fingerprint hashes,
  plus the pack's link to the design at revision `R`. It is written once with the card,
  so the human reads exactly what the checker checked and what the signature covers;
- one option, as today's sign-off card has.

The card stores its binding in a new `neo_questions.subject_json` column,
`{ revision, scope, fingerprint, attempt }`, where `attempt` is the id of the passing
check attempt the card was posted from. The migration adds the column only.

A card with a subject is button-only. `buttonOnlyCard` covers `plan-signoff` cards that
have a subject, so `neo.question.recordReply` refuses them; `neo.question.retire` already
refuses every `plan-signoff` card. A button answer is recorded only through
`neo.question.answer` from the local web UI with `answeredBy: 'button'`.
`neoPlanRefusal` and `neoPlanConsent` require `answeredBy === 'button'` only for a card
with a subject. Cards without one, open or answered, are the ones Neo wrote before this
change; they keep today's rules unchanged, so no existing card needs migrating.

`planNeoQuestionPrune` (`todo-start-gate.ts`) retires an open card when its revision or
fingerprint is stale. This card is the only consent path for a plan PR: the coding
pack's `cardPolicy` rejects any other merge card for a PR that belongs to a plan todo
for which `consentNeeded` is true, with `plan_signoff_is_daemon_owned`, so a hand-written
merge card cannot come back.

### 5. Signing is the merge consent, checked again at the merge

The consent gate calls `neoPlanConsent` in every merge attempt, with the head that attempt
read. So an answered card stops counting the moment the todo is removed, a step changes,
the check goes stale or the head moves; pruning is not needed to revoke it.

**A signed plan is frozen until it is done.** One pure check, `neoPlanFrozen(before,
after)`, runs on the plan's live steps before and after every todo mutation: in the
shared mutation commit (`neoTodoMutations`, `storage/repositories/neo-todo-mutation-commit.ts`)
and in `neo.todo.add`. A plan is signed once any of its cards has a button answer, and
stays signed until the plan todo is done or failed; a head change does not unsign it. If a signed plan's mutation would change its fingerprint, or would remove the
plan todo itself, it is refused with `plan_step_signed`. That covers editing a
step, adding a step, attaching an existing todo by editing its `after`, and removing a
step, so nothing can change between the signature, the merge and the plan's completion.

After the plan is done, the same check still refuses edits, adds and attachments, which
would start unsigned work. Removing a step is then allowed, because it never starts
anything and the signature has already been used.

So nothing Neo does can change or withdraw a signed plan while a merge may be in flight,
whatever happens to the head. A new head only makes the consent stale: the merge gate
holds the PR, the steps are unchanged, so the check and card run again for the new
revision and the human signs it. A signed plan is changed only after it ends: Neo removes
the steps it no longer wants and starts a new plan with its own check and card. To drop a
signed design, the human closes the PR; once the replacement grace
(`CODING_PR_REPLACEMENT_GRACE_MS`) passes with no replacement PR, the coding pack's judge
fails the plan todo (`codingTodoCheck` in `todo-prs.ts`, "closed without merging"),
which ends the freeze, and its steps never
start because their prerequisite failed. There is no amendment card and no post-merge
re-sign path.

Two fences keep the signed plan the one that runs:

- **The design.** The merge uses `--match-head-commit` with the revision consent named
  (`daemon-merge-attempt.ts`), so only the signed design can merge.
- **The steps.** The freeze above keeps the fingerprint fixed from the signature to the
  plan's completion. As a second check, `neoPlanRefusal` finishes the plan todo only when
  the live steps hash to the fingerprint on the button-answered card, and a step starts
  only after the plan todo is done.

**Completion reads the signature, not the current check.** The card is posted only from
a passing attempt for its revision and fingerprint, and records that attempt. So after
the merge, `neoPlanRefusal` finishes the plan todo when a button-answered card names the
merged revision (`plan.ready`, phase 1) and the live steps' fingerprint; it does not look
at `plan_check_json`. A later attempt that replaced the check while the merge was in
flight, for example after the head moved R to S and back to R, cannot block the plan:
the card for R still matches what merged. The merge gate still requires the current check
before a merge starts, as `neoPlanConsent` says.

On a failed or retried merge, the gate reads consent again from scratch. Otherwise, after
the merge the `pr_merged` check passes, `neoPlanRefusal` finds the steps and the button
signature for the merged revision, the plan todo is done, and the steps start through the
existing start gate. Nothing after the signature needs Neo or the human.

## Tests to add with the slices

- Readiness to drafted steps: a ready implementation plan gets one breakdown todo, which
  starts and records steps with no merge and no consent; a replay adds none; a report for
  an old revision is refused.
- Design-only: a design-scoped plan gets a card at readiness, consent with no steps and
  no check, and the PR merges with no implementation step; changing the scope retires the
  card.
- Head moves during merge: consent is read at R, the head moves to S (a new check attempt
  replaces the R one) and back to R, the merge at R succeeds, and the plan completes from
  the R card and its steps start.
- Frozen plan: after a button answer, editing a step, adding a step, attaching an
  existing todo by its `after`, and removing a step are all refused before the plan is
  done; after it is done, removal is allowed and the rest stay refused. Removing the
  signed plan todo is refused until it is done or failed, including while its merge runs
  and after the head moves away and back.
- Checker verdicts: a report that arrives before `work.start` returns counts; after a
  restart with an open attempt no second checker starts; a second report for the same
  attempt, or one for a stale attempt, is refused; an attempt with no verdict goes
  `silent` at the deadline and `neo.plan.recheck` starts the next one.

## Limits

- A signature binds one revision. If the branch must be updated after signing, the new
  head needs a new check and card. The daemon merges right after the answer, so this is
  rare.
- A non-plan PR that needs human sign-off keeps today's path.
- In the second policy row the human still merges by hand after signing; the card says so.

## Slices

Five PRs off `dev`, after lsm/HyperNeo#12587 and lsm/HyperNeo#12598 merge, each with its
tests. Each one is safe alone and reachable from production, so knip passes without
unwired code, and no rollout flag is needed.

1. Owner: plan gaps before `no_worker` (`attention/owner.ts`). It only changes the reason
   Neo is told.
2. Bindings: the steps fingerprint and the pack revision on checks and cards; `fail`
   verdicts recorded; sign-off cards with a subject button-only. The subject here is
   `{ revision, scope, fingerprint }`; `attempt` joins it in slice 4, when attempts get
   ids. It tightens today's gate and keeps today's order.
3. Breakdown (lsm/HyperNeo#12599): the `plan.ready` pack hook, the `breakdown_json`
   column, the breakdown todo started at readiness, and the `steps` report. It only
   drafts steps; merge and sign-off still follow today's order until slice 5.
4. Checker: `neo.plan.check` with the durable attempt, nudge, and `fail`/`silent` wake.
   The daemon starts the checker instead of Neo, still in today's order. That works
   because `plan.ready` from slice 3 already answers ready at the merged head once the PR
   merges, so in today's post-merge order the checker starts on the merged revision.
5. Order: the plan merge hold, the daemon-posted card through `cardPolicy`, the consent
   gate with its design-only branch, and the frozen signed steps, together, because a
   hold without a card would stall every plan PR. The same PR makes the plan card the
   sole consent path, updates the `plan_check_missing` and lsm/HyperNeo#12598's
   `successor_missing` texts (Neo no longer adds steps or starts checkers itself) and Neo's
   tool descriptions,
   and removes `checkPlan` from Neo's `work.start`.
