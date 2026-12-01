# One way for a step to wait

A running todo that waits on the human's choice keeps getting Resume/Remove
cards that do not offer the choice (#12132). The cause is that a step can be
paused in several parallel ways, each judged separately. This note makes
`neo.todo.wait` the only way a started or queued step waits, and lists the
order in which the other ways fold into it.

## Root cause

`nextStepOwner` (`attention/owner.ts`) reads these pause paths one by one:

- a wait condition: `blockedBy: 'waiting'` with `wait.until`, read by the
  runner's `refreshWait` sweep through the pack's `wait.read`;
- prerequisites in `dependsOn`;
- an open card covering the todo (`neoTodoCovered`, `todo-state.ts`), which
  makes the owner `human`;
- hold and pause cards (`NEO_HOLD`, `NEO_PAUSE`, `daemon-cards.ts`);
- `blockedBy: 'question'`, set and cleared by the runner's
  `neo.todo.wait-on-human` pipeline from card coverage, and
  `blockedBy: 'needs-human'`, set when a worker reports a question.

The loop in #12132 is the coverage path. Neo asked a choice with
`neo.question.ask {todoId}`. The human replied in chat with a remark;
`recordNeoReplyAnswer` (`intake.ts`) stored the words as the answer, the card
closed, and coverage ended. Nothing recorded that the step was still waiting,
so `nextStepOwner` saw an idle worker and woke Neo with `idle_worker`. Neo's
only way to ask the human about a started step was
`neo.todo.hold {decision: true}`, which opens a Resume/Remove card. A chat
reply closed that card the same way, and the loop repeated.

The `core.todo_done` condition (#12089) added a case to the wait path; the
coverage path did not change. Patching chat-reply rules or prompt text would
be a third patch on one of several paths.

## Design

1. **Waiting on the human is a wait condition.** The core pack adds
   `core.card_picked {questionId}`, read by the same `refreshWait` sweep as
   `core.todo_done`. Its `read` is a pure function of the card: met when the
   card is answered and every answered value is one of its options; failed
   with "closed without a pick: <the human's words>" when it is answered with
   other words; failed with "retired" when it is retired; following
   `replacedBy` when Neo replaced it; pending while it is open.
2. **Asking about a step sets the wait.** `neo.question.ask` with a `todoId`
   on a started or queued todo writes the card and the todo's wait
   (`blockedBy: 'waiting'`, `until: core.card_picked`) in one transaction.
   The plan is pure; the write stays the effect at the end of the existing
   pipeline. The card no longer holds the todo just by being open.
3. **A chat reply that picks nothing closes the card, as today.** The next
   sweep marks the wait failed with the human's words. `nextStepOwner`
   already returns `wait_failed` for a failed wait, so Neo wakes with the
   reason and the words, and can ask again with a new card. No Resume/Remove
   card is needed. A pick ends the wait; the runner's existing
   `todo.wait_ended` note tells Neo to continue the worker.

For these cards `nextStepOwner` reads the wait, not coverage: the coverage
fact skips cards that set a wait.

## Folding the other paths

Each fold is its own small PR, in this order. Each one moves a path onto
`core.card_picked` and deletes what it replaces.

1. Neo's own cards on a step: design points 1 to 3. This fixes #12132.
2. Hold and pause cards. `neo.todo.hold {decision: true}` sets a
   `card_picked` wait on its Resume/Remove card; the existing
   `planNeoDaemonCardActions` still applies the pick. `neoTodoHeldBy` and the
   hold-card coverage go.
3. The other daemon cards that cover a todo (worker blocker, retries
   exhausted, check overdue, human step) open with a `card_picked` wait.
4. Delete coverage: `neoTodoCovered`, the `human` owner it feeds,
   `blockedBy: 'question'` with the `wait-on-human` pipeline, and the
   `already_waiting` gates.
5. `blockedBy: 'needs-human'`. A worker's question waits on Neo, not on a
   condition. Relaying it already opens a card, which then sets a
   `card_picked` wait; until then the `unanswered` owner reason covers it.
   This PR removes the blocker after checking every reader of it.

Two things stay apart. `dependsOn` orders steps that have not started; a
started step already waits on another through `core.todo_done`. A plain hold
(`blockedBy: 'held'`) is the human setting a step aside with no condition.

## Tests for the first PR

- Replay of #12132: a running todo; Neo asks a choice card with its `todoId`;
  the todo waits on `core.card_picked`. A chat reply that picks nothing closes
  the card; after the sweep the wait is failed with those words and
  `nextStepOwner` returns `wait_failed`, not `idle_worker`. Without the fix
  the same replay returns `idle_worker`.
- A pick by button or in chat ends the wait and the todo continues.
- Replacing the card keeps the step waiting on the new card.
- Retiring the card fails the wait.
