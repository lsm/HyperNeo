# Four states for an open step

Status: design. Builds on [One way for a step to wait](one-way-to-wait.md).

## Problem

An open Neo todo can sit with nobody moving it and nobody told. Three cases
seen in real use:

- A todo was added with a check and no instruction. The step before it
  finished, the check needed work nobody had been given, and the daemon
  waited 24 hours before handing it to Neo (`attention/owner.ts:76-79`,
  `NEO_CHECK_DEADLINE_MS` in `daemon-cards.ts:13`). `TodoDraft` makes the
  instruction optional (`todo-operations.ts:103`).
- A todo held before #12003 stayed held with no end. Owner is `nobody`
  for any held todo (`owner.ts:50`), and the hold's stored review time has
  no reader.
- A held todo also got a card. The card makes the owner `human`
  (`owner.ts:49`), but answering it leaves the hold in place, so the step
  falls back to `nobody`.

The cause is the same each time: a step can be in a place no one owns, or
in two places at once. The store has three open states (`todo`, `doing`,
`blocked`), with nine `blockedBy` reasons on `blocked` (`neo-ask.ts:97-107`)
and `hold` and `wait` beside them, and each reader maps them on its own.

## The model

Every open step is in exactly one of four states:

| State                     | Meaning                                     | Who moves it      |
| ------------------------- | ------------------------------------------- | ----------------- |
| Working                   | A worker runs it, or it is Neo's turn       | the worker or Neo |
| Waiting on the human      | An open card names it                       | the human         |
| Waiting on something else | An earlier step, a pack condition or a time | that thing        |
| Set aside                 | The human parked it                         | the human         |

Nothing else exists. Done and removed steps are closed and out of scope.

A step can have several movers at once, as [one way to wait](one-way-to-wait.md)
requires: open cards, a hold, a wait condition, unfinished earlier steps. All
of them are kept, and the step resumes only when every one has ended. The
state shown is the first that applies, in `nextStepOwner`'s existing order
(`owner.ts:49-80`) with two changes, marked new:

1. Waiting on the human: an open card (line 49); new: not when every open
   card naming the step is parked.
2. Set aside: a hold (line 50); new: or every open card naming the step is
   parked (rule 4).
3. The step's own `wait` (lines 51-57): Neo's turn if it failed or a
   condition wait is past its review time; Working with the daemon when a
   time-only wait is due; otherwise Waiting on something else.
4. Neo's turn: the step failed, or an earlier step was removed or failed
   (lines 58-64).
5. Waiting on something else: an unfinished earlier step (line 65).
6. Working: a `question` or `needs-human` blocker with no card, then a
   worker whose state is unknown, running or queued (lines 66-71).
7. New: Neo's turn when the step has no live worker (none, or idle) and
   either no instruction or no target: reason `work_missing` with no
   instruction, else `no_worker` (rule 2).
8. New: Neo's turn when the step has no live worker and its `blockedBy`
   is `environment`, `stalled`, `worker` or `check`; the reason is that
   blocker. Today `nextStepOwner` never reads these four, so an idle step
   with an unmet pack check shows the pack wait instead.
9. Waiting on something else: the pack says the check is not met yet
   (line 72).
10. Working, for every other case (lines 73-80).

Storage keeps `state` plus `blockedBy` as today; only `question` and
`needs-human` stop being stored (rule 3). Each stored blocker maps to one
tier:

| `blockedBy`               | Set by                                       | Tier and state                              |
| ------------------------- | -------------------------------------------- | ------------------------------------------- |
| `held`                    | the human's hold                             | 2, Set aside                                |
| `waiting`                 | `neo.todo.wait`                              | 3, Waiting on something else, or Neo's turn |
| `failure`                 | a failed check or worker                     | 4, Working: Neo's turn                      |
| `question`, `needs-human` | a worker question; no longer stored (rule 3) | 6, Working: Neo's turn or the daemon        |
| `environment`             | a worker's environment blocker               | 8, Working: Neo's turn                      |
| `stalled`                 | a rescue that could not start a fresh worker | 8, Working: Neo's turn                      |
| `worker`                  | the session is failed or needs the human     | 8, Working: Neo's turn                      |
| `check`                   | the pack judged the check blocked            | 8, Working: Neo's turn                      |

A live worker (tier 6) still comes first for every blocker from tier 8 on,
and cards, holds, waits and earlier steps come before all of them.

So a pending human action is never hidden by a hold, and ending one mover
never hides another. One overlap is an accepted limit of this order: while
the step's own wait is active (tier 3), a failed or removed earlier step
(tier 4) is not shown, even when the wait fails or is due for review: that
is Neo's turn for the wait itself (`owner.ts:51-57`). The broken step shows
only after the wait is cleared: its condition is met, its time passes, or
someone stops it. Every stored condition wait has a review time: the
caller's, or 7 days after it starts (`todo-operations.ts:576-578`). That
bounds when the wait becomes Neo's turn, not when the broken step shows:
tier 3 still comes first, so the broken step stays hidden until the wait is
cleared.

- **Working** includes every case where Neo must act: a failed or stalled
  worker, a worker that stopped, a check the pack calls blocked, a broken
  environment, a question with no card. These are reasons inside Working,
  not separate states. Until #12193 replaces it (its slice 4 deletes the
  ladder), Neo is woken by the existing `todo.neo_step` attention ladder
  until the step moves: at once, then after 1 hour, 4
  hours and 1 day, then once a day (`attention/decide.ts:86-89`,
  `123-131`). How Neo is told is defined by #12193.
- **Waiting on the human** exists only while an open, unparked card names
  the step. A step whose open cards are all parked is Set aside (rule 4). A `question` or
  `needs-human` blocker with no card is Working: Neo's turn
  (`owner.ts:66-69` already says so).
- **Waiting on something else** must name what it waits on: an unfinished
  earlier step (`dependsOn`), a `wait` with `until`, or a `wait` with a
  time. A time-only wait ends on its own (`todo-runner.ts:1174-1179`) and
  the step returns to Working.
- **Set aside** is set only by the human. Since #12003 the hold operation
  refuses an agent caller (`todo-operations.ts:941-943`). Parking a card
  (`neo.question.hold`, `human_only`) is the same act: that card's wait
  stays, and only the human ends it. A set-aside step has no clock.

A step ready to start, with no worker yet, is Working with the daemon
starting it. If the daemon cannot start it, that is Neo's turn now, not
after a deadline.

## Rules

### 1. One function decides the state

`neoStepPlace(facts)` returns one of the four states plus the reason and
the mover. It wraps `nextStepOwner`, and the human queue's `queueStep`
(`human-queue.ts:19-45`) reads it instead of mapping owners itself. The
queue's `waiting` on `neo` and on `daemon` both become Working.
Neo's step list and the web todo badges read the same value.

### 2. Every step has an instruction

A step with no instruction is a step nobody was told to do. `neo.todo.add`
and the steps in `neo.ask.propose` (which share `NeoTodoDraftSchema`,
`ask-record-operations.ts:57`) require an instruction on every todo, with no exceptions: not for a
check-only step, not for Neo's own step, not for a bind. Today
`TodoDraft` makes it optional (`todo-operations.ts:103`), refuses one on
a bind (`todo-operations.ts:137-138`) and pairs instruction with target
both ways (`todo-operations.ts:139-140`); all three change. The add fails
with `work_missing` when the instruction is missing.

The pairing becomes one-way: a target still needs an instruction, but an
instruction no longer needs a target.

- A step with an instruction and no target is Neo's own step, such as a
  check-only step. The daemon cannot start it, so it is Neo's turn from
  the moment it is ready (`no_worker`, tier 7), and Neo does it or gives it
  a target. Tier 7 sits ahead of the pack wait, so an unmet check never
  parks such a step with the pack; cards, holds, waits, prerequisites and a
  live worker still come first. The step facts gain `target`, whether the
  todo has one.
- A start or send target gets the instruction as its brief, as today.
- A bind target attaches a session that is already running. Its
  instruction says what that session must finish, and the daemon sends it
  to that session when it binds, as a continue does.
- A step that waits on reviewers or CI, such as a pull request merge, still
  has a doer: its instruction tells the worker to watch the review, fix
  findings and see it merged.

`neo.todo.edit` can change the instruction of a step that has not started,
but never clear it. Its guards change to match: `work_incomplete`
(`todo-operations.ts:513-514`) takes the one-way pairing, and `has_work`
(`todo-operations.ts:515-521`) stops refusing a step that already has an
instruction. The 24-hour grace for a check-only step goes away, and
so does the `owner.ts:76-79` path for a step with no instruction.

Existing rows are repaired at read time, not by a migration. An open step
with no instruction is Working, Neo's turn, reason `work_missing`, from the
next sweep, by tier 7 ahead of any pack wait, unless an earlier tier
applies. This includes existing binds, which today have a target and no
instruction: while the bound session is live (tier 6) the step stays
Working with that worker; once it is idle or gone, tier 7 makes it Neo's
turn with `work_missing` (today `packWaiting` returns
`pack` before the deadline is read, `owner.ts:72`). Neo gives it an instruction or
removes it; until then it is woken like any other Neo turn: on the same
ladder until #12193 replaces it (its slice 4 deletes the ladder).

### 3. A card is the only way to wait on the human

This is the [one way to wait](one-way-to-wait.md) change: opening a card
about a step sets its wait, and `blockedBy: 'question'` and
`'needs-human'` stop being stored. The rule here adds one constraint: a
step's state never depends on a stored blocker the card already implies.

### 4. Only the human ends a set-aside mark

A hold and a parked card are each a wait that only the human ends. A step
may have both, and other cards too. A step whose open cards are all parked
shows Set aside, not Waiting on the human: the step facts gain `parked`,
true when every open card naming the step has `heldAt`, and tiers 1-2 read
it. This changes only the state shown. `neoQuestionCoversTodo` and
`neoTodoCovered` (`todo-state.ts:29-37`) stay as they are, so a parked card
still pauses its step through coverage (`todo-state.ts:46`) and the test "a
held card is listed as held and still covers its todo"
(`neo-human-queue.test.ts:213`) still holds. Coverage stops pausing only in
slice 4, in the same change that gives each card, parked or not, its own
wait, so no parked card is ever without a pause. Answering or unparking one card ends
only that card's wait; the step stays put while any hold, card or other
wait remains. The only todo-level hold `reviewAt` values sit on rows held
before #12003, such as the m538 backfill; nothing on `dev` writes or reads
one, and the hand-fix below covers those rows.

## Slices

Each slice is about 300 production lines or less, off fresh `dev`.

1. **Build** `neoStepPlace` with tests over every `nextStepOwner` outcome,
   including the `parked` fact (display only; coverage unchanged).
   Reachable from the human queue only.
2. **Wire** the human queue, Neo's step list and the web badges to it.
3. **Build + wire** the required instruction in rule 2 (add, propose,
   edit and bind), the `target` fact and tiers 7 and 8 ahead of the pack wait, which also
   gives existing rows their `work_missing` turn; delete the check deadline
   path in `owner.ts`.
4. The one-way-to-wait design's own slices for rule 3.
5. **Delete** the leftovers: owner `nobody` for anything but set aside,
   `planNeoBlockCards` (no caller on `dev`), and the stall reminder clock
   (`neo-stall-reminder-write.ts`, three reminders two hours apart, then
   none), so the `todo.neo_step` attention ladder (1 hour, 4 hours, 1 day,
   then daily) and the runner's `todo.stalled` note (at once, then after 4
   hours, `attention/decide.ts:101`) are the only clocks that wake Neo
   about a step, until #12193 replaces the ladder (its slice 4 deletes the
   ladder). Neo-turn delivery is defined by #12193.

There is no data migration. Before slice 5 merges, the live daemon's open
todos are checked; any held row from before #12003 is fixed by hand.

## Acceptance

- Every open step in a test fixture of all `nextStepOwner` outcomes maps
  to exactly one of the four states.
- Adding or proposing any todo without an instruction fails with
  `work_missing`,
  including a check-only step and a `bind`; a bind with an instruction
  is accepted and the bound session receives it.
- A todo with an instruction and no target is accepted and is Neo's turn
  once ready, even when its pack check is not met; with an open card, a
  hold, an active wait or an unfinished earlier step it shows that state
  instead. A target without an instruction is refused.
- Editing a step's instruction to empty is refused; changing it on a step
  that has not started is accepted.
- A step whose only card is parked shows Set aside, not Waiting on the
  human, and its runner pause is unchanged until slice 4.
- An existing open step with no instruction is Neo's turn with
  `work_missing` on the next sweep, not a pack wait, unless an earlier tier
  applies. An existing bind with no instruction is Working while its
  session runs, and Neo's turn with `work_missing` once the session is
  idle or gone, even when its pack check is not met.
- A ready step the daemon cannot start is Neo's turn on the next sweep.
- A step blocked by `environment`, `stalled`, `worker` or `check` with no
  live worker is Neo's turn, even when its pack check is not met; with a
  live worker it is Working with that worker.
- Every stored `blockedBy` value maps to the tier in the table above.
- A step with two open cards, or a card and a hold, stays paused after one
  of them ends and resumes only when all have ended; it shows exactly one
  state throughout, by the order above.
