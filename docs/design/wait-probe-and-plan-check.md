# Waits that check themselves, and plan checks from any worker

Status: proposal for human review. Refs lsm/HyperNeo#12420. Design only; no code in
this PR.

A step that waits on something outside, such as an idle queue, can stall for hours
with no one acting on it. A plan reviewed by a Desktop worker cannot pass its gate.
This design closes both. Each change is one superpipe pipeline whose decisions are
pure functions; reads and effects stay at its ends.

## What happens today

- `neo.todo.wait {reason, reviewAt}` with no `until` has owner `nobody` until
  `reviewAt` (`attention/owner.ts`), and `reviewAt` may be 30 days out
  (`admitNeoTodoWait`). No pack can read a condition like "the queue is idle", so
  `refreshWait` (`todo-runner.ts`) has nothing to check, and no one notices a
  condition that never comes.
- The only daemon-side clock a worker can rely on is a session schedule. A
  `reminder` has a constant facts digest, so after its first delivery it is
  skipped as unchanged and backs off. That is documented. `schedule.self.create`,
  which fires every time, admits only started HyperNeo workers
  (`admitSelfWakeCaller`). A Codex or Claude Desktop worker has no clock at all.
  The todo's free-text reason can still say "woken every 10 minutes", because the
  cadence is written there by hand instead of read from a record.
- A plan todo needs a plan check before sign-off (`neoPlanRefusal`). The checker
  reports with `message.send {check}`. `hyperneo send`, the only reply path of a
  Desktop worker, has `--from` and `--kind` and nothing else (`session-cli.ts`).
  `recordPlanCheck` (`neo/service.ts`) returns without a word on five different
  mismatches, so a checker never learns why its check did not count. A plan whose
  checker runs on Desktop cannot pass. Neo's way out is to remove the plan todo,
  which loses the full step list; steps are then added one at a time and run in
  sequence instead of in parallel.

## 1. A wait can carry a probe

`neo.todo.wait` gains `probe: {every, ask}`. `every` is minutes, 1 to 240. `ask` is
the one question the worker answers, for example "Is the queue idle? If it is, do
the switch and report done; if not, reply with what you see." The probe is stored
on the wait (`wait_json`), like `until` and `reviewAt`, and ends with it. It is the
only record of the cadence. The status line reads it from there ("checks every
10 min, last asked 14:20, due for review 15:10"); nothing copies it into
`blockedReason`.

`admitNeoTodoWait` accepts a probe only on a started todo with a worker session.
A probe works for any adapter, because it is sent the way `proceed` sends a
continuation, through `work.send`. `requireNeoTodoContinuable` already admits a
blocked todo with a session.

`neo.todo.waitProbe` runs on the todo tick next to `refreshWait`:

```text
read facts: the wait, the worker's status, the last probe time      (read)
decideWaitProbe(facts, now) -> send | busy | not_due                 (pure)
send probe.ask to the worker through work.send                      (effect)
record lastProbeAt on the wait                                       (write)
```

`decideWaitProbe` returns `busy` while the worker's turn is running or it waits on
the human, so probes never pile up. A worker that sees the condition met just does
the step and reports, as it does for any other turn. The daemon does not parse
replies; the replies are already recorded as the worker's turns.

## 2. A probed wait has a deadline and an owner

`reviewAt` becomes the time by which the waiter expects the condition. A probed
wait without `reviewAt` gets `since + 1 h`. The waiter can set a longer one when it
knows the condition is slow. A wait that never names the time lets a quiet failure
last as long as the 30-day cap. One hour keeps the cost of a false alarm at one
extra Neo turn, while a missed one can cost a night.

`nextStepOwner` changes in two lines:

- Before `reviewAt`, a probed wait belongs to `daemon`, which is sending the
  probes, not `nobody`.
- At `reviewAt`, a probed wait goes to Neo as `wait_review`, the same as a wait
  with `until`. Neo re-plans: it drains the queue itself, merges the step into
  another window, or waits again with a stated reason and a new `reviewAt`. A wait
  with only `reviewAt` and no probe keeps today's meaning: it resumes then.

## 3. A plan check from any worker, and refusals that say why

`hyperneo send <session> --check pass|fail --steps <id,id,…> [text]` maps to
`message.send {to, check: {verdict, stepIds}, text}` in `planSessionCommand`. The
plan-check brief (`neoPlanCheckBrief`) names this command next to `message.send`.

`recordPlanCheck` becomes the pipeline `neo.planCheck.record`:

```text
read facts: the checker's start delivery, the todo, the doer,
            the usable plan-check models                             (read)
decidePlanCheck(facts, check) -> {record} | {refuse: reason}         (pure)
write plan_check_json, or reply the reason to the checker           (effect)
```

`decidePlanCheck` holds the five conditions that return early today, each with its
own reason: `check_not_pass`, `no_check_delivery`, `steps_differ` (naming the ids
expected), `checker_is_doer` and `same_model_as_doer`. The refusal goes back to the
checker as a message, so it can fix and resend. A `fail` verdict is still not
recorded, but the checker is told that Neo got it.

No new gate on removing a plan todo. Neo can do anything the human can, and with
this change the check can pass, so the cause of that removal is gone.

## Acceptance tests

1. A wait with a probe every 10 min sends `ask` to a Codex Desktop worker at each
   due time. While the worker's turn runs, it sends nothing.
2. With no `reviewAt`, the probed wait is due an hour after `since`. Before then
   `nextStepOwner` is `daemon`; after, it is `neo('wait_review')`.
3. A wait with only `reviewAt` still resumes at that time, unchanged.
4. The status line of a probed wait shows its cadence, last probe and review time
   from `wait_json`.
5. `hyperneo send <neo> --check pass --steps a,b` records a plan check that passes
   `neoPlanRefusal(…, 'check')`.
6. Each of the five mismatches sends its reason to the checker and writes nothing.
