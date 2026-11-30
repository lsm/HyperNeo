# Work that waits: todo waits, reserved workers, and what the phone counts

Status: proposal. Design only; no code in this PR.

Three gaps leave approved work sitting without anyone looking at it:

1. A wait recorded as a hold has only a sentence. Nothing checks whether the
   thing it waits for has happened, and `nextStepOwner` gives a held todo to
   nobody (`attention/owner.ts`), so Neo is never reminded of it.
2. A todo sent to a named worker queues while another doing todo holds that
   worker, even when that todo only waits for its PR and the worker is idle.
   Neo is told the worker is working, so it leaves the wait alone.
3. The phone's "In progress" chip lists every todo item in progress whose
   owner is not the human, and labels the `daemon`, `worker` and `pack` owners
   all "Running". Most of them are waiting for a review, a merge, a queue slot
   or an earlier step. A Neo step over a day old becomes a `waiting` item with
   owner `neo`, which no chip but "All work" shows.

Each fix reuses what exists: the coding PR reader and ledger, the todo
mutation writer, the owner function, the runner's worker-wait wake, the
`todo.neo_step` wake and the human queue. No worker is shared between todos.

## 1. A wait says what it waits for

"On hold" means only that the human set a todo aside: no condition, no timer,
and Neo is never reminded of it. An agent that waits uses its own operation,
`neo.todo.wait`, which sets `blockedBy: 'waiting'`. `neo.todo.hold` from an
agent is refused (`hold_is_human`) unless it opens a decision card.

```ts
{ todoId, reason, until?: { pack: 'coding'; kind: 'pr_merged'; params: { urls } }, reviewAt?: number }
```

- **`until`** is the end condition. The pack decides which conditions it
  accepts (`NeoTodoPack.wait.accepts`); the coding pack accepts
  `coding.pr_merged` or `coding.checks_passing` with a non-empty list of
  valid PR URLs. `checks_passing` ends when every named PR is merged or its
  checks pass; a PR with no checks never passes. The core pack accepts
  `core.todo_done {todoId}` for an existing todo: it ends when that todo is
  done and fails if it is removed or if it ends up waiting back on the waiter. Wait edges count in the `after` cycle check. This is how a started step waits for
  another step, since `after` cannot change once a todo started. Anything else,
  including an empty list, is refused (`unsupported_until`).
- **`reviewAt`** is when the wait is looked at again. With `until` the default
  is 7 days after the wait starts. A time in the past or more than 30 days
  away is refused.
- A wait needs at least one of the two (`wait_needs_end`). A todo the human
  holds refuses a wait (`todo_held`); `reason: null` stops waiting.

The wait is stored in its own nullable column, `neo_todos.wait_json`:
`{ since, until, reviewAt, failed }`, where `failed` is `{ at, url, reason }`.
Waiting again or stopping replaces it. A human hold keeps only `{ heldAt }` in
`hold_json`.

**Reading the condition.** The timed refresh sweep already runs the todo's own
`check` on every open todo (`todo-runner.ts`, `refresh`). Right after it, for a
todo still waiting with `until`, the pack reads exactly those URLs through the
same PR reader its checks use (`readPrs`). It does not read the todo's turns
and does not accept replacement PRs; the todo's own completion check keeps its
current behaviour, including finishing a waiting todo.

Results are matched to the named URLs by the coding PR identity
(`codingPrKey`). The first matching row wins:

| PR read | Result |
|---|---|
| the read failed, or any named PR has no result | no change; next sweep reads again |
| any named PR closed without merging | failed |
| every named PR merged | end |
| otherwise (some still open) | no change |

A time-only wait ends once `reviewAt` has passed.

**Writing the result.** The result is applied through the existing todo
mutation writer, which re-plans against the latest row. The write also checks
that the row still waits with the same `since`. A new wait, a manual stop,
completion or a closed ask in between makes the write a no-op.

- **End** applies the same patch as `reason: null`. An unstarted todo returns
  to `todo` and the normal start gates. A started todo becomes `blocked` by
  `worker` with its binding intact. After the write, Neo gets one digest line
  through `neo.attention.tell` (`todo.wait_ended`, one-shot) naming the PR that
  merged, or the review time, and for a started todo that its worker needs
  continuing. A restart between the write and the digest can lose that line;
  the todo's state still shows the end.
- **Failed** keeps the wait and writes `failed` once, with the closed PR's URL.

**Who looks at a wait.** In `nextStepOwner`:

| Todo | Owner |
|---|---|
| covered by a card | human (unchanged, first) |
| held by the human | nobody |
| waiting, `failed` set | neo, reason `wait_failed`, since `failed.at` |
| waiting with `until`, `now >= reviewAt` | neo, reason `wait_review`, since `reviewAt` |
| waiting, time only, `now >= reviewAt` | daemon (the next refresh ends it) |
| waiting, otherwise | nobody |

The two wait events render only stored wait facts (the todo id, the wait
reason, and for `wait_failed` the PR URL and reason), not the todo's title, so
their text and attention identity (todo, `since`, reason, rung) stay the same
across sweeps and edits. While the wait stays in place, reminders repeat on the
existing ladder. The sweep raises `todo.neo_step` only for approved or started
todos, as today. Neo answers by acting on the todo, stopping the wait, or
waiting again with a new `reviewAt`.

Rows held before this change read as human holds; they are re-set by hand.

Dependencies (`after`) are unchanged.

## 2. The worker-wait wake says when the worker is only reserved

The rule stays: one worker serves one open todo, and the queue and dispatch
rules do not change.

The runner already handles this wait. When a send-target todo waits for its
worker, `recordWaits` (`todo-runner.ts`) stores the reason "Waiting for worker
…, which is working on …", starts its nudge ladder, and at 60 minutes wakes Neo
with `todo.stalled`. That wake is the one path. What is wrong is its text: it
says the worker is working, even when the worker is idle and its todo only
waits for a PR, so Neo leaves it to the daemon.

The reason text changes when the holder is **only reserving** the worker:

- the holder is bound to that worker (an actual ref, not only a send target)
  and is doing;
- its worker's last status is `done` or `stopped` (not `failed`, `needs_you`,
  running, queued or unknown);
- its check is `coding.pr_merged` and one PR that check is still waiting on
  is open. The coding pack answers this through one optional hook,
  `NeoTodoPack.openPr(todoId)`: it takes the open PRs from its existing ledger
  read and keeps only those the current check counts, the same selection
  `codingTodoCheck` makes (the named PRs, or a turn PR only where the check
  accepts it as a replacement). A closed or historical PR, an open PR the
  check would not count, or another check kind does not qualify.

Then the reason reads "Waiting for worker …, which is idle but kept by
"<holder>" while <PR> is open", and the 60-minute wake carries it with the way
on: wait for that PR, or add a replacement todo for another worker to the same
ask first and then remove this one with `replacedBy` (removing first drops the
link). Otherwise the text is unchanged.

The clock is the existing nudge ladder. Today `recordWaits` restarts it only
when a todo enters a worker wait, so a wait that began as "working" would
never wake again once the holder goes idle. `recordWaits` therefore also
restarts it whenever the stored reason changes between the working and the
reserved form, or the target worker or PR changes. A candidate that arrives
after the holder went idle waits its own 60 minutes; one queued while the
holder worked gets a fresh 60 minutes from the moment the holder qualifies.
A holder that works again flips the text back, and a later idle restarts it
again. An earlier "working" wake does not stop the reserved one.

## 3. The phone separates working from waiting

Every queue item carries one `step`, which is also its Inbox tab. A todo
waiting on something also says what, computed from the same step row as
`owner`:

```ts
step?: 'you' | 'working' | 'waiting' | 'held'; // a card is 'you' or 'held'
waitingOn?: 'neo' | 'earlier_step' | 'daemon' | 'pack' | 'condition';
```

| Step row | `step` | `waitingOn` |
|---|---|---|
| owner worker, last status `running` | working | — |
| owner worker, last status `queued` | waiting | daemon |
| owner pack | waiting | pack |
| owner prerequisite | waiting | earlier_step |
| owner daemon | waiting | daemon |
| owner nobody, held by the human | held | — |
| owner nobody, waiting on a condition | waiting | condition, with `reason` |
| owner neo (including `wait_review`, `wait_failed`) | waiting | neo |
| owner human | you | — |

`neoStepFacts` keeps the last observed `queued` apart from `running` for this;
the owner rows themselves do not change. "Working" means the last observed
status.

The tabs are Waiting on you, Working, Waiting, On hold, All, with the codes
`you`, `working`, `waiting`, `held`. "On hold" means only that the human set
the work aside; anything that waits for a condition is under Waiting.

- Waiting on you counts asks; the other tabs count items.
- Rows, counts and deep links read the same `step`.
- A row shows a label only under Waiting, from `waitingOn`. A condition wait
  also shows its stated reason, and a pack wait the pack's own status line
  (`NeoTodoPack.statusLine`), so core never names what a pack waits for. A Neo
  step over a day old stays under Waiting.
- A todo with no `step` shows only under All.

## Slices

1. **Daemon: waits.** `neo.todo.wait`, `wait_json` and its migration, `until`
   and `reviewAt` validation, the read and fenced write in the refresh sweep,
   the digest, the waiting owner rows. Tests through the real operations and
   refresh: an unstarted and a started todo released on merge, and the next
   sweep after a started end; a merged-plus-missing pair and a closed-plus-missing
   pair change nothing; a closed PR gives `wait_failed` with its URL; a failed
   read changes nothing; an unrelated merged PR of the same todo does not end
   it; the todo's own check finishing while waiting; a new wait during a pending
   read; empty or unknown `until` refused; a time-only wait ends at its review
   time; a human hold never wakes Neo; repeated sweeps send one digest and one
   wake per rung, also after a title edit between sweeps.
2. **Daemon: queue steps and the reserved-worker reason.** `step` /
   `waitingOn`, `NeoTodoPack.openPr`, and the reason text in `recordWaits`.
   Tests: each row of the step table; a send-target todo behind an idle holder
   with an open PR gets the reserved text and one wake 60 minutes after both
   were first seen together, none before, also for a candidate that arrives
   late and for one queued while the holder worked (working wake first, then
   a reserved wake 60 minutes after the holder went idle); a changed target
   restarts it; an open PR the check would not count
   (an unrelated one, or a replacement older than the closed named PR) does
   not qualify; a holder whose worker is running, `needs_you`, failed or unknown, a
   closed or historical PR, or a holder with another check kind keeps today's
   text.
3. **Phone: Working and Waiting.** The filters and labels from `step`, legacy
   mapping, one predicate for rows, counts, labels and links, and each todo
   item in exactly one of the four chips (a day-old Neo step included);
   screenshots in light and dark.

## Limits

- A PR read is only as fresh as the refresh sweep.
- Waits no reader can see (quota recovery, a release outside the daemon) use
  `reviewAt` only; Neo decides then.
- A reserved todo still waits until Neo or the human moves it.
