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
in two places at once. The store has five open shapes (`todo`, `doing`,
`blocked` with nine `blockedBy` reasons, `neo-ask.ts:97-107`), and each
reader maps them on its own.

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
(`owner.ts:49-51`): Waiting on the human, then Set aside, then Waiting on
something else, then Working. So a pending human action is never hidden by
a hold, and ending one mover never hides another.

- **Working** includes every case where Neo must act: a failed or stalled
  worker, a worker that stopped, a check the pack calls blocked, a broken
  environment, a question with no card. These are reasons inside Working,
  not separate states. Neo is woken at once and again on every sweep until
  the step moves.
- **Waiting on the human** exists only while an open, unparked card names
  the step (`neoQuestionCoversTodo`). A `question` or `needs-human` blocker
  with no card is Working: Neo's turn (`owner.ts:66-69` already says so).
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

### 2. A step without an instruction must be a real wait

`neo.todo.add` and `neo.todo.edit` refuse a todo with a check and no
instruction unless the pack marks that check kind as moved by others: a
pull request merged or approved by reviewers and CI, a deployment run by a
pipeline. Each pack declares this per check kind. A check that needs our
own work, such as an issue closed or evidence, needs a doer: an instruction
and target, or a `bind` target that attaches a running session as the doer
(`TodoDraft` requires a bind to have no instruction). Otherwise the add
fails with `work_missing`. A bound doer finishes as the
[plan-steps](plan-steps-finished.md) design says: done only when its check
passes and it reports nothing left.

A todo with neither check nor instruction is Neo's own step: Working, owner
Neo, as today (`owner.ts:80`).

The 24-hour grace for a check-only step goes away.

Existing rows are repaired by the same rule at read time, not by a
migration. A check-only step with no doer whose check is not moved by others
no longer counts as a pack wait (today `packWaiting` returns `pack` before
the deadline is read, `owner.ts:72`): it is Working, Neo's turn, reason
`work_missing`, from the next sweep. Neo gives it a doer or removes it; until
then it is woken on every sweep like any other Neo turn.

### 3. A card is the only way to wait on the human

This is the [one way to wait](one-way-to-wait.md) change: opening a card
about a step sets its wait, and `blockedBy: 'question'` and
`'needs-human'` stop being stored. The rule here adds one constraint: a
step's state never depends on a stored blocker the card already implies.

### 4. Only the human ends a set-aside mark

A hold and a parked card are each a wait that only the human ends. A step
may have both, and other cards too. Answering or unparking one card ends
only that card's wait; the step stays put while any hold, card or other
wait remains. The todo-level hold's `reviewAt` has no reader and is dropped
from new writes.

## Slices

Each slice is about 300 production lines or less, off fresh `dev`.

1. **Build** `neoStepPlace` with tests over every `nextStepOwner` outcome.
   Reachable from the human queue only.
2. **Wire** the human queue, Neo's step list and the web badges to it.
3. **Build + wire** the pack `movedByOthers` flag and the add/edit refusal
   in rule 2, and the read-time `work_missing` turn for existing rows;
   delete the check deadline path in `owner.ts`.
4. The one-way-to-wait design's own slices for rule 3.
5. **Delete** the leftovers: owner `nobody` for anything but set aside,
   `planNeoBlockCards` (no caller on `dev`), the hold `reviewAt` write.

There is no data migration. Before slice 5 merges, the live daemon's open
todos are checked; any held row from before #12003 is fixed by hand.

## Acceptance

- Every open step in a test fixture of all `nextStepOwner` outcomes maps
  to exactly one of the four states.
- Adding a check-only todo whose check needs our own work fails with
  `work_missing`; the same todo with a `bind` target, or a check-only
  pull-request merge step, is accepted.
- An existing check-only step with no doer and an own-work check is Neo's
  turn with `work_missing` on the next sweep, not a pack wait.
- A ready step the daemon cannot start is Neo's turn on the next sweep.
- A step with two open cards, or a card and a hold, stays paused after one
  of them ends and resumes only when all have ended; it shows exactly one
  state throughout, by the order above.
