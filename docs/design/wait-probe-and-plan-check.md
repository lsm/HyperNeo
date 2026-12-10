# Waits that check themselves, and plan checks from any worker

Status: proposal for human review. Refs lsm/HyperNeo#12420. Design only; no code in
this PR.

A step that waits on something outside, such as an idle queue, can stall for hours
with no one acting on it. A plan reviewed by an external Desktop worker cannot pass
its gate. This design closes both. Each change is one superpipe pipeline whose
decisions are pure functions; reads and effects stay at its ends.

## What happens today

- `neo.todo.wait {reason, reviewAt}` with no `until` has owner `nobody` until
  `reviewAt` (`attention/owner.ts`), and `reviewAt` may be 30 days out
  (`admitNeoTodoWait`). At `reviewAt`, `refreshWait` (`todo-runner.ts`) treats a
  wait without `until` as met and releases it, whether the condition happened or
  not. Pack readers cover other todos and PR merges or checks; no reader covers a
  condition like "the queue is idle", and no one notices one that never comes.
- A recurring `reminder` schedule has a constant facts digest, so once delivered it
  is skipped as unchanged and backs off, unless recorded progress changes the
  digest. `schedule.self.create`, which fires every due time, admits only started
  HyperNeo workers, including the HyperNeo desktop worker profile. An external
  Codex or Claude Desktop worker can get one-shot wakes from Neo or the user, but
  no recurring check. The wait's reason is free text in `blockedReason`; a cadence
  written there proves nothing about deliveries.
- A plan todo needs a current plan check before the sign-off card opens
  (`neoPlanRefusal`). The checker reports with `message.send {check}`. Neither
  `hyperneo send` (`--from`, `--kind`) nor the HyperNeo desktop `report` tool
  (`operations/mcp-server.ts`) carries `check`. `recordPlanCheck`
  (`neo/service.ts`) returns early and silently for several causes, and the
  repository's `record` can also refuse silently when the steps changed after the
  brief. A checker that only has these paths cannot pass the gate and is not told
  why. In the incident behind #12420, the plan todo was then removed and the
  remaining steps were added one at a time.

## 1. A wait can carry a probe, run by the session scheduler

`neo.todo.wait` gains `probe: {every, ask}`. `every` is minutes, 1 to 240. `ask` is
a read-only check the worker runs, for example "Is the queue idle? If it is,
report that it is; if not, end your turn without a report. Change nothing." An
unmet probe sends nothing to Neo, so a short cadence does not wake Neo on every
probe. A met probe sends one report; Neo then ends the wait and continues the
step, so the step acts only on Neo's current authority. A probe that arrives
late can at worst produce a stale report, never an action. The probe is stored
on the wait (`wait_json`), like `until` and `reviewAt`. The status line reads the
cadence and review time from there; nothing copies it into `blockedReason`.

Delivery reuses the session scheduler instead of a new sender. It already skips a
running, queued or `needs_you` target (`skipped_busy`, `skipped_needs_you`),
keys each occurrence by one message id (`schedule:<id>:<occurrence>`), and ends a schedule whose source is gone (`source_gone`).

- A `wait_probe` source is registered next to `reminder` and `self_wake`. Its
  source id is `<todoId>:<wait.since>`, so a replaced wait has a new source id. It
  has a daily run limit of 1500, like `self_wake`, so it fires every due time
  instead of backing off.
- Its `facts` is pure over the todo row and the worker's queued inputs,
  `decideWaitProbe(todo, sourceId, queued, now)`. It returns null when the todo no
  longer waits with this `since`, has no probe, or `now >= reviewAt`; that
  finishes the schedule as `source_gone`. It returns `not_due` while an earlier
  probe of this wait is still queued, so probes coalesce to one. Otherwise it
  returns the ask.
- The fire pipeline reads source liveness before its busy and `needs_you` skips.
  Today `skipped_busy` returns before the source is read, so a cleared wait on a
  busy worker would keep rescheduling. With the liveness read first, a gone
  source ends the schedule at its next due time whatever the worker is doing.
- The `neo.todo.wait` write step creates the schedule (cadence `every`, target the
  todo's worker ref) in the same transaction as the wait. A probe is admitted only
  for a started todo whose worker is a local external adapter (Codex or Claude
  Desktop), the path whose queued inputs carry the expiry below. Other workers
  are refused `probe_unsupported_worker`: a HyperNeo worker sets its own
  `self_wake`, and a remote worker's queued input cannot be dispatched locally.

A scheduled `work.send` to a local Codex or Claude Desktop worker can be accepted
into the worker input queue (`delivered: false`) and dispatched later, behind
other turns. The scheduler counts that as fired, so its single pending job does
not by itself bound the probes waiting in that queue. Each probe input therefore
carries its wait generation (`sourceId`) and expiry (`reviewAt`). The queued
input's pure `decide` in `worker-input-delivery.ts` re-reads the todo before
dispatch and returns a new action, `expire`, when the wait changed or `reviewAt`
passed. `expire` settles the input as `probe_expired` without the failure report
that `fail` sends to Neo, so a routine cancellation wakes no one. The daemon does
not parse replies.

An unconfirmed send is recorded as `skipped_delivery_unconfirmed` and that
occurrence is never resent. The next occurrence reserves a new message id, so no
receipt is read back across occurrences; the review deadline is the fallback if
probes keep going unconfirmed.

If the daemon can observe the condition itself, a typed `until` reader is simpler
and preferred. The probe is for conditions only the worker can see.

## 2. A probed wait is not released by its deadline

`refreshWait` releases a wait at `reviewAt` only when it has neither `until` nor a
probe. A probed wait stays waiting, and `nextStepOwner` hands it to Neo:

- Before `reviewAt`, a probed wait belongs to `daemon`, which runs the probes,
  not `nobody`.
- At `reviewAt`, a wait with `until` or a probe goes to Neo as `wait_review`,
  which the attention sweep already surfaces. Neo re-plans: it drains the queue
  itself, folds the step into another window, or waits again with a new
  `reviewAt`. A wait with only `reviewAt` keeps today's meaning: it resumes then.
- With both `until` and a probe, `until` still releases the wait when met, and the
  probe stops with it.

Default deadline: a probed wait without `reviewAt` gets
`since + max(1 h, 4 × every)`. It is an escalation budget, not a probe count.
The nominal slots are one interval apart from creation: five at a 10-minute
cadence before the one-hour review (10 to 50 min), three at 240 minutes before
the sixteen-hour review (4, 8 and 12 h). Each next run is computed from when the
previous one settled, so delivery time, scheduler delay and busy skips can leave
fewer probes. Neo reviews at the deadline regardless. An explicit `reviewAt`
follows today's rule (future, within 30 days), so an urgent wait can ask for an
earlier review. The cost of reviewing too early is one extra Neo turn; the cost
of too late can be a night.

## 3. Plan checks through every report path, with typed refusals

- `hyperneo send <session> --check pass|fail --steps <id,id,…> <text>` maps to
  `message.send {to, text, check}` in `planSessionCommand`. Text stays required,
  as the simple envelope needs it.
- The desktop `report` tool gains the same optional `check` field and forwards it.
  Today it replaces every receipt that is not accepted with "Report was not
  delivered." It changes to show a rejected receipt's `reason`.
- `neoPlanCheckBrief` names both paths next to `message.send`.

`recordPlanCheck` becomes the pipeline `neo.planCheck.record`, run from the report
handler as today:

```text
read facts: the checker's start delivery, the todo, the doer,
            the usable plan-check models                             (read)
decidePlanCheck(facts, check) -> {record} | {refuse: reason}         (pure)
record plan_check_json in the repository transaction                 (write)
```

The send's existing receipt carries the outcome. The report handler returns
`{kind: 'rejected', reason}` for a refusal, so the CLI and the desktop tool show it and no new
worker turn starts. Reasons: `no_check_delivery`, `todo_gone`,
`checker_model_unknown`, `doer_model_unknown`, `steps_differ` (naming the ids
expected), `checker_is_doer`, `same_model_as_doer`, and `steps_changed` when the
write-time check in `record` fails. Some of these cannot be fixed by resending;
the checker then reports `--kind blocked` with the reason. A `fail` verdict is
accepted and delivered to Neo as a message; it never records a passing check. The
existing authorization and write-time checks stay as they are.

No change to removing a plan todo: with this change a valid check can pass.

## Acceptance tests

1. A wait with a probe every 10 min delivers `ask` to a Codex Desktop worker at
   each due time; a running or queued worker gets `skipped_busy`; an unconfirmed
   send is recorded and that occurrence is not resent. An unmet probe sends no
   report to Neo. A probe on a HyperNeo or remote worker is refused
   `probe_unsupported_worker`.
2. Clearing, replacing or reaching the review time of a probed wait ends its
   schedule as `source_gone` at its next due time, also while the worker is busy.
   A probe accepted into the worker input queue and still queued across a wait
   replacement or `reviewAt` settles `probe_expired`, is never dispatched, and
   sends nothing to Neo. A second due time while a probe is queued sends nothing.
3. A tick across `reviewAt` with the condition still unmet leaves the probed wait
   waiting, and `nextStepOwner` returns `neo('wait_review')`. Before `reviewAt` it
   returns `daemon`.
4. A wait with only `reviewAt` still resumes at that time, unchanged.
5. Default `reviewAt` is one hour at `every: 10` and sixteen hours at
   `every: 240`. With runs skipped or slow, the wait still reaches Neo at that
   time. An explicit earlier `reviewAt` is accepted.
6. `hyperneo send <neo> --check pass --steps a,b "checked"` and the desktop
   `report` tool with `check` each record a plan check that passes
   `neoPlanRefusal(…, 'check')`.
7. Each refusal reason returns as a rejected send receipt with that reason and
   writes nothing, including `steps_changed` when a step is added after the brief.
   The desktop `report` tool shows that reason, not "Report was not delivered."
