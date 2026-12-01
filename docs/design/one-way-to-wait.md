# One way for a step to wait

A running todo that waits on the human's choice keeps getting Resume/Remove
cards that do not offer the choice (#12132). The cause is that a step can be
paused in several parallel ways, each judged separately. This note makes
`neo.todo.wait` the only way a started or queued step waits, and lists the
order in which the other ways fold into it.

Changes `neo-todo-minimal.md` (the rule that a todo waits on the human exactly
when an open card covers it), and the same rule in `neo-asks-the-human.md`,
`neo-attention.md`, `work-waits.md` and `neo-inbox.md`. Fold 3 updates these
notes when it deletes coverage.

## Root cause

`nextStepOwner` (`attention/owner.ts`) reads these pause paths one by one, in
this order:

- an open card covering the todo (`neoTodoCovered`, `todo-state.ts`), which
  makes the owner `human`; hold and pause cards (`NEO_HOLD`, `NEO_PAUSE`,
  `daemon-cards.ts`) cover their todo the same way;
- the human's plain hold, `blockedBy: 'held'`;
- a wait condition: `blockedBy: 'waiting'` with `wait.until`, read by the
  runner's `refreshWait` sweep through the pack's `wait.read`;
- prerequisites in `dependsOn`;
- `blockedBy: 'question'`, set and cleared by the runner's
  `neo.todo.wait-on-human` pipeline from card coverage, and
  `blockedBy: 'needs-human'`, set when a worker reports a question.

The loop in #12132 is the coverage path. Neo asked a choice with
`neo.question.ask {todoId}`. The human replied in chat with a remark;
`recordNeoReplyAnswer` (`intake.ts`) stored the words as the answer, the card
closed, and coverage ended. Nothing recorded that the step was still waiting,
so `nextStepOwner` saw an idle worker and woke Neo with `idle_worker`. The
`hold_is_human` refusal steers Neo to ask the human about a started step with
`neo.todo.hold {decision: true}`, which opens a Resume/Remove card, so Neo
used it. A chat
reply closed that card the same way, and the loop repeated.

The `core.todo_done` condition (#12089) added a case to the wait path; the
coverage path did not change. Patching chat-reply rules or prompt text would
be a third patch on one of several paths.

## Design

1. **Waiting on the human is a wait condition.** The core pack adds
   `core.card_answered {questionId}`, read by the same `refreshWait` sweep as
   `core.todo_done`. Its `read` is a pure function of the card:
   - pending while the card is open;
   - met when it is answered: a reply card (no options) by any words, a
     choice card only when every answered value is one of its options;
   - failed with "closed without a pick: <the human's words>" when a choice
     card is answered with other words, and with "retired" when Neo retires it;
   - following `replacedBy` when Neo replaced it.
2. **A card on a started step sets the wait.** The two paths that open a card
   to hold a running step set the wait on it: `neo.question.ask` with a
   `todoId` (choice and reply kinds, opened or replacing), and the pause card
   from `neo.todo.hold {decision: true}`. A pure function plans the todo
   patch, `blockedBy: 'waiting'` with `until: core.card_answered` and no
   `reviewAt`, from the draft and the todo. The card and the patch are written
   in one transaction at the end of each existing pipeline, and that
   transaction re-reads the todo and runs the plan and its gates (the
   `needs-human`, `already_waiting` and `todo_held` rules below) on what it
   reads, so a worker report committed after the pipeline first read the todo
   wins: the card opens without a wait and the todo keeps `needs-human`, or
   under the other two rules the ask is refused. The plan stays pure; only
   its input is read inside the transaction. Nothing on `dev` opens the other
   daemon causes; `neoDaemonCardDraft` is called only from
   `planNeoDaemonCardPrune` and `planNeoHoldCard`, and that stays. Worker
   questions and relays are left out: their todo stays
   `blockedBy: 'needs-human'`, which answer delivery to the worker and the
   runner's moved-on cleanup read, and their answer, picked or not, already
   goes to the worker. So `neo.question.ask` with a `todoId` leaves a
   `needs-human` todo unpatched, even when it replaces that todo's card. A
   step has one wait at a time: `neo.question.ask` with a `todoId` refuses
   with `already_waiting` when the todo waits on another condition, such as
   `core.todo_done`, so answering the card cannot release it early, and with
   `todo_held` on a todo the human holds (`blockedBy: 'held'`), as
   `planNeoTodoEdit` refuses a wait there today, until fold 5. Neo can still
   ask without a `todoId`. The pause card is already refused on a waiting
   todo (`planNeoHoldCard`).

   The step stops its worker when the wait is set, as `neo.todo.wait` and the
   pause card already do (`controls.stop`); if the stop fails the card is not
   opened. A report already in flight can still land after the wait is
   committed, so the worker-question writers in `question-operations.ts`
   (`stageNeoWorkerQuestion` and `neo.question.storeWorkerReport`) also refuse
   a todo with `blockedBy: 'waiting'`. They read the todo inside their own
   transaction, so the check and the write are serialized against the wait,
   as `recordWorkerBlocker` already does (`worker-blocker.ts`). Without this a
   late report would rewrite `blockedBy` to `needs-human` and orphan the wait.

   A card that sets a wait no longer holds its step just by being open.
   `nextStepOwner` checks coverage before the wait, so the `covered` fact it
   reads (`neoStepFacts` in `neo-todo-session-repository.ts`) skips a card
   that the todo waits on through `core.card_answered`, and the owner comes
   from the wait. The attention drop gate in `service.ts` keeps using
   `neoTodoCovered`, so events about a step stay dropped while its card is
   open. `neoTodoCovered`
   itself is unchanged, so the human queue still shows the card once, not the
   step beside it, and `requireNeoHoldCardClear` still refuses a new hold or
   wait while the card is open. That gate skips a release today (it checks
   only `(input.hold ?? input.wait) != null`), so this design extends it to
   also refuse `neo.todo.wait` with reason null while the todo's
   `core.card_answered` card is open. Once the card closes and the wait fails, Neo
   may release it (`neo.todo.wait` with reason null) or ask again with a new
   card, which sets a new wait in its place.

   The pause card must also survive pruning: `planNeoDaemonCardPrune` keeps a
   pause card only for a `doing` todo or one blocked by `question` or
   `needs-human`, so it would retire the card and fail the wait before the
   human answers. Its keep predicate also keeps a card while a covered todo
   waits on `core.card_answered` for that card's id; the opening check in
   `planNeoHoldCard` is unchanged. A card retired because its `retireWhen`
   check passed means the question no longer matters, not that the human
   declined. `retireCheckedQuestion` releases `question` and `needs-human`
   todos through `commitState` with an empty patch, which leaves a `waiting`
   todo as it is (`decideTodoState`). So in the same transaction it clears the
   wait explicitly for a todo waiting on that card, with the same release
   patch `planNeoTodoEdit` writes for `wait: null`, and the wait does not
   fail.

3. **A chat reply that picks nothing closes the card, as today.** The next
   sweep marks the wait failed with the human's words. `nextStepOwner`
   already returns `wait_failed` for a failed wait, so Neo wakes with the
   reason and the words, and can ask again. No Resume/Remove card is needed.
4. **An answer continues the step.** Ending a wait leaves a started todo
   `blocked` on its worker with "Continue the worker" (`planNeoTodoEdit`), and
   its worker was stopped when the wait was set. From that state
   `nextStepOwner` returns `idle_worker` (or `no_worker` without a session),
   and the attention sweep turns it into a `todo.neo_step` wake on its next
   pass. The wake is derived from the stored todo, not written beside the
   wait, so a stop right after `refreshWait` commits still wakes Neo after
   restart. The wake's identity comes from its `since`, and `idle_worker`
   uses the worker's idle time, which may predate the wait; if Neo already
   had that wake, the new one would be deduplicated. So for a todo blocked by
   `worker` with the hold-released reason, `nextStepOwner` takes `since` as
   the later of its usual time and the todo's `updatedAt`, which the release
   write sets. That applies to both `idle_worker` (the worker's idle time) and
   `no_worker` (the latest of creation, approval, start and prerequisites).
   Each ended wait then gets its own wake. A pause card's wait can end in the
   sweep before the delivery applies the card's action, and an `idle_worker`
   wake then would ask Neo to continue a step the human chose to remove. So
   the step facts the session repository builds carry `cardActionPending`
   when an answered pause card links the todo and its `actionsAppliedAt` is
   still null, and `nextStepOwner` returns `daemon` for it until the action
   is applied.
   `todo.wait_ended` stays a digest and nothing relies on it. A pause card's
   pick still runs its action through
   `planNeoDaemonCardActions`; the answer delivery refreshes the waits on the
   answered card before it applies the action, so Resume continues a todo that
   no longer waits. Ending the wait leaves that todo blocked by `worker`,
   which `neoDaemonCardCovers` does not match for a pause card, and the
   delivery tells Neo about a refused action only while the cause still
   covers the todo. So for a pause card the report rule reads the answered
   card, not the wait: a refused or failed action is always reported while
   any todo the card links is not `done` or `removed`. This holds whether the
   sweep or the delivery ended the wait, and after a restart between the two.

## Known limits

The core state changes commit atomically: the card with its wait, the answer,
the wait ending or failing, a `retireWhen` retirement with its release, and the
worker-question refusal. Two restart windows stay open on purpose, because
closing them would need durable dedupe on every send path:

- A pause card's action runs before `actionsAppliedAt` is set. If the daemon
  stops after Resume queued or sent the worker's continuation and before that
  mark, the retry runs Resume again. Worst case: the worker gets a duplicate
  continuation.
- The direct `work.send` path has no durable dedupe. If the daemon stops
  between the send and its record, Neo cannot tell whether the worker got the
  message. Worst case: Neo has to check the worker and send again.

## Folding the other paths

Each fold is its own small PR, in this order, and deletes what it replaces.

1. Design points 1 to 4. This fixes #12132.
2. Cards on queued steps: the hold card and plan sign-off steps set the same
   wait; `neoTodoHeldBy` and `neoAskQuestionHolds` go.
3. Delete coverage: `neoTodoCovered`, the `human` owner it feeds,
   `blockedBy: 'question'` with the `wait-on-human` pipeline, the coverage
   checks in the `already_waiting` gates, and the unused daemon causes. It
   rewrites the coverage rule in `neo-todo-minimal.md`,
   `neo-asks-the-human.md`, `neo-attention.md` (the owner table and the
   covered-by-card drops), `work-waits.md` and `neo-inbox.md` to say a todo
   waits on the human when it waits on `core.card_answered`.
4. `blockedBy: 'needs-human'`. Worker-question and relay cards set the same
   wait, answer delivery to the worker reads the wait instead of the blocker,
   and the blocker goes after checking every reader of it.
5. The human's plain hold (`blockedBy: 'held'` with `hold.heldAt`). It
   becomes a wait with `until: core.human_release {}`, whose `read` is always
   pending, and is written with no `reviewAt` (the wait patch in
   `planNeoTodoEdit` adds a seven-day `reviewAt` to any `until`, which would
   wake Neo with `wait_review`), so `nextStepOwner` gives it to nobody as
   today. Only the human's
   release (`neo.todo.hold` with reason null) clears that wait; an agent's
   wait edit refuses it, as `hold_is_human` does now. The `held` blocker and
   the `hold` field go.

`dependsOn` stays apart: it orders steps that have not started, and a
started step already waits on another through `core.todo_done`.

## Tests for the first PR

- Replay of #12132: a running todo; Neo asks a choice card with its `todoId`;
  the todo waits on `core.card_answered`. A chat reply that picks nothing
  closes the card; after the sweep the wait is failed with those words and
  `nextStepOwner` returns `wait_failed`, not `idle_worker`. Without the fix
  the same replay returns `idle_worker`.
- The same replay on a pause card from `neo.todo.hold {decision: true}` ends
  in `wait_failed`, and no further Resume/Remove card is opened.
- A worker that was already idle, whose `idle_worker` wake Neo already had,
  gets a new wake when a card wait on its step ends.
- The sweep ends a pause card's wait before the delivery applies Resume, and
  again for Remove: until the action is applied the step's owner is
  `daemon` and Neo gets no wake; after Remove the step is removed, and after
  Resume the worker runs.
- A started step with no worker gets a new `no_worker` wake each time one of
  its card waits ends, not one wake for the first only.
- A stop right after `refreshWait` ends a card wait: after restart the next
  sweep wakes Neo with `idle_worker` for that step.
- A pick by button or in chat ends the wait and wakes Neo; Neo's
  `neo.todo.continue` then sends the worker on. Resume on a pause card sends
  the worker on through the card action.
- Any answer to a reply card ends its wait.
- Replacing the card keeps the step waiting on the new card; retiring it
  fails the wait.
- Resume on a pause card whose `neo.todo.continue` is refused or fails tells
  Neo the human's choice and the reason, both when the sweep ended the wait
  before the delivery ran and when the daemon restarted between ending the
  wait and running the action.
- A prune sweep while a pause card's todo waits on it keeps the card open and
  the wait pending.
- While a card covers a todo that waits on it, `nextStepOwner` returns the
  wait's owner, not `human`: `wait_failed` after a non-pick reply.
- `neo.question.ask` with `replaces` on a worker-question card leaves the
  todo `blockedBy: 'needs-human'`.
- On a todo whose `core.card_answered` wait is pending, `neo.todo.wait` with
  a new condition and a release with reason null are both refused with
  `already_waiting`, and the wait is unchanged. After a non-pick reply fails
  the wait, a release clears it and a new card with the `todoId` replaces it.
- A worker report that commits between the ask's first read and its card
  transaction keeps `blockedBy: 'needs-human'`; the card opens with no wait.
- Asking with a `todoId` stops the step's worker. A worker report committed
  after the wait, as from a report in flight when the worker stopped, is
  refused and leaves the wait and `blockedBy: 'waiting'` unchanged.
- While the card is open the human queue shows the card and not the step.
- A `retireWhen` pass on the card releases the waiting step instead of
  failing its wait.
- On a todo the human holds, `neo.question.ask` with its `todoId` is refused
  with `todo_held` and the hold is unchanged.
- On a todo that waits on `core.todo_done`, `neo.question.ask` with its
  `todoId` is refused and the wait is unchanged.
