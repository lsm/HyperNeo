# One way for a step to wait

Status: direction only. A full design comes before any code.

A started or queued step can pause in several ways today, each read on its
own by `nextStepOwner` (`attention/owner.ts`):

- an open card covering the todo (`neoTodoCovered`), which makes the owner
  `human`, including hold and pause cards (`NEO_HOLD`, `NEO_PAUSE`);
- the human's plain hold, `blockedBy: 'held'`;
- a wait condition, `blockedBy: 'waiting'` with `wait.until`, read by the
  runner's `refreshWait` sweep;
- `blockedBy: 'question'`, set and cleared from coverage by the runner, and
  `blockedBy: 'needs-human'`, set when a worker reports a question.

Each path has its own rules for how it starts, ends and wakes Neo, and bugs
such as #12132 come from the gaps between them.

## Direction

One change replaces them all with `neo.todo.wait`, with no period where the
old and new paths run side by side:

- Waiting on the human becomes a wait condition on a card, read by the same
  sweep as `core.todo_done`. Opening a card about a step sets that wait; the
  card being open no longer pauses anything by itself.
- The human's plain hold becomes a wait that only the human ends.
- A step can hold several waits at once: one per open card, the hold, and
  any other condition. A new wait never replaces an earlier one, and the
  step resumes only when every wait has ended. Today a todo stores one
  `wait`, while coverage pauses it apart from that wait for as long as any
  covering card is open; the one wait must keep both.
- `neoTodoCovered` as a pause, the `human` owner it feeds,
  `blockedBy: 'question'` and `'needs-human'`, the hold and pause cards, and
  the `already_waiting` coverage gates are deleted in that same change.
- `dependsOn` stays apart: it orders steps that have not started.

The design that follows must list every reader of the deleted facts and say
what each reads instead, so the change lands whole.
