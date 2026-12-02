# One way for a step to wait

Status: design. Builds slice 4 of [Four states for an open step](four-step-states.md):
a card sets the wait, and `blockedBy: 'question'` and `'needs-human'` stop
being stored. Line references are to `dev` at `b123cc47a6`. Paths are under
`packages/daemon/src/lib/neo/` unless they start with `storage/`
(`packages/daemon/src/storage/`), `shared/` or `web/`.

## Problem

A started or queued step can wait on the human in three stored ways, each
with its own start, end and wake rules:

- an open card naming the step pauses it by coverage (`neoTodoCovered`,
  `todo-state.ts:34-37`), read separately by the start gate, the launcher,
  the nudge, the queue and the owner;
- the runner flips a started step to `blockedBy: 'question'` while a card
  is open and its worker is idle, and back to `doing` when no card is left
  (`waitOnHuman`, `todo-runner.ts:1311-1348`);
- a worker question stores `blockedBy: 'needs-human'` with no card
  (`question-operations.ts:101-113`, `worker-blocker.ts:98-111`) and again
  when Neo relays it as a card (`question-operations.ts:238-250`).

Bugs such as #12132 come from the gaps between them.

## Decision

A step waits on the human only through its stored wait, `blockedBy:
'waiting'`. Opening a card about a step sets that wait in the card's own
transaction; closing the last card about it ends the wait in the closing
transaction. Nothing else stores a wait on the human.

The card is the wait's record. A card already stores the steps it is about
(`neo_questions.todos`, `storage/repositories/neo-ask-todo-repository.ts:1240-1250`);
the step stores only that it waits. A wait that exists only because of
cards is a **card wait**: `blockedBy: 'waiting'` with a `wait` holding
`since` and neither `until` nor `reviewAt`. No other wait has that shape,
because `neo.todo.wait` requires one of the two (`todo-operations.ts:1018-1024`).
Nothing new is stored, no column is added, and there is no migration.

### Several waits at once

A step can wait on several things, and resumes only when all have ended:

| Wait                | Where it is recorded                              | Who ends it                      |
| ------------------- | ------------------------------------------------- | -------------------------------- |
| each open card      | the card's `todos`                                | answering or retiring the card   |
| the human's hold    | `blockedBy: 'held'` and `hold`                    | the human                        |
| a condition or time | `blockedBy: 'waiting'` with `until` or `reviewAt` | the runner's `refreshWait` sweep |
| an earlier step     | `dependsOn`                                       | that step finishing              |

`blockedBy` holds one value, so the cards are not a separate stored blocker.
One pure rule makes every write respect them (rule 1). A hold or a
condition wait written over a card wait replaces it, which is safe: when
the hold or condition ends, rule 1 puts the step back to a card wait if a
card is still open. This keeps the signed four-states storage: `held` and
`waiting` stay as they are, and only `question` and `needs-human` go.

The [direction note](#what-the-direction-note-asked-that-this-design-does-not-do)
also asked for the hold to become a wait and for hold and pause cards to go;
neither is needed for slice 4, so this design leaves both as they are.

## Rules

### 1. One rule decides the card wait

`decideTodoState` (`todo-state.ts:77-185`) runs on every todo write through
`recomputeTodoState` (`updateTodo`, `commitState`, `recompute` and
`claimStart`, `storage/repositories/neo-ask-todo-repository.ts:977-1088`).
It gains one fact, `cardOpen`: some open card names the step
(`neoTodoCovered`, parked or not). The rule, applied after every other
branch has made its patch, for a step that is not done or removed:

1. `cardOpen` and the result would be `todo` or `doing`, or would leave
   `held` or `waiting` for anything but `held`, `waiting`, `done` or
   `removed`: the patch becomes `state: 'blocked'`, `blockedBy:
'waiting'`, `wait: { since: now }`, `blockedReason: 'Waiting for the
human to answer.'`, `nextAction: 'Answer the card.'`.
2. Not `cardOpen`, the step has a card wait, and the write changes
   nothing else: the patch becomes `todo` when the step has not started,
   else `doing`. Leaving `blocked` already clears `blockedBy`, `wait` and
   the reasons (`writeTodo`, `neo-ask-todo-repository.ts:1033-1041`).
3. Otherwise the patch is unchanged. A step blocked by `failure`, `check`,
   `environment`, `stalled` or `worker` keeps that blocker while a card is
   open: nothing runs it, the card shows first (four-states tier 1), and
   when Neo or the human clears the blocker while the card is still open,
   part 1 turns the step into a card wait.

A card wait that ends returns a started step to `doing`, not to
`blocked: worker` as a released hold does. If the card's answer was
delivered to the worker, the worker is running; if not, the worker is idle
and the step is Neo's turn by four-states tier 10 (`idle_worker`). Neo is
told of the answer by the card itself (`neoQuestionAnsweredNote`,
`question-operations.ts:1035`), so no `todo.wait_ended` note is sent.

### 2. The card sets and ends the wait in its own transaction

Every write that opens, narrows or closes a card recomputes each open step
the card names, inside the same SQLite transaction as the card write:

- **Open:** `askQuestion` (`neo-ask-todo-repository.ts:1225-1264`) wraps the
  insert and, for each id in the stored `todos`, `commitState(id, {}, now,
{ state: 'no_opinion' })`. `replaceQuestion` and `reopenRetiredQuestion`
  reach it. Callers that already run in a transaction
  (`writeCardReply`, `replaceQuestion`) nest into it.
- **Close:** `answerQuestion` (`:1293-1340`) and `retireQuestion`
  (`:1363-1382`) recompute the card's steps after `changeQuestion`, in their
  existing transactions. The extra loop in `retireByCheck` (`:1145-1147`)
  goes, since `retireQuestion` now does it.
- **Narrow:** `rewriteCard` (`:1483-1495`), the daemon-card prune, recomputes
  the steps it drops from `todos` instead of writing `state: 'todo'` on
  `plan.released`.

A card that names no step is about every unstarted `todo` or `blocked`
step of its ask family, as today (`neoAskQuestionHolds`,
`todo-state.ts:52-61`, used at `neo-ask-todo-repository.ts:1247`); it drops
the `blockedBy === 'question'` case, since a started step waiting on
another card already has its own card.

So a card and its wait are written together or not at all, and closing
the last card resumes the step before any card action runs: the daemon
card's Start, Resume or Remove (`planNeoDaemonCardActions`,
`daemon-cards.ts:225-255`) acts on a step that is already `todo` or
`doing`.

### 3. A worker question

A worker asks in one of three ways. None stores a blocker; all keep what
they store today besides it:

- **Final line `Blocked (needs_human): …`** (`worker-blocker.ts`): writes
  `report` and the `blockerReport` nudge record, and leaves the state
  alone. The worker has ended its turn, so the step is Neo's turn
  (`idle_worker`). The turn report's hint to relay or answer
  (`turn-report.ts:121`) reads the parsed final line, not the stored
  blocker. `environment` is unchanged.
- **Worker report with options** (`stageNeoWorkerQuestion`,
  `question-operations.ts:69-128`): writes `report` and the
  `workerQuestion` nudge record, and wakes Neo as today.
- **Neo relays it as a card** (`neo.question.storeWorkerReport`,
  `question-operations.ts:139-260`): opens the card with its answer route;
  rule 2 sets the card wait. The todo write keeps `report` and drops the
  blocker fields.

When the card is answered, the answer transaction ends the wait (rule 2)
and `neo.question.deliverAnswer` sends the answer to the worker. Its gate
(`question-answer-delivery.ts:68`) becomes: the step is open (`todo`,
`doing` or `blocked`), the ask is open and the step is still assigned to
the asking session. The trailing `resume` loop for `needs-human` steps
(`:296`) goes.

When the worker moves on without the answer, the runner's `follow` today
retires its card for a `needs-human` step (`todo-runner.ts:1381-1393`).
That branch keeps its other tests (the worker's turn question is gone and
no answer is pending) and replaces `needs-human` with: the step has a card
wait. It retires the open cards whose `todoId` is the step, which ends the
wait by rule 2, so its own `state: 'doing'` write goes. `follow` today skips
`held` and `waiting` steps (`todo-runner.ts:1356-1361`); it now skips only
`held` and condition waits, so it keeps following a worker whose step
waits on a card.

### 4. The human answers by free chat

- **Reply quoting the card:** answered as today with `answeredBy: 'chat'`
  (`recordNeoReplyAnswer`, `intake.ts:376-410`). Free words are accepted on
  a reply card, a yes/no card and a relayed worker question; a choice card
  that is not relayed asks the human to pick an option or its number
  (`planNeoChatCardAnswer`, `intake.ts:363-373`). The answer closes the card
  and ends the wait (rule 2).
- **Chat that does not quote the card:** the card stays open and the step
  keeps waiting; the message reaches Neo as chat. Neo cannot answer a card
  for the human (`neo.question.answer` needs the local user,
  `question-operations.ts:1015`). Neo acts on the words in one of two ways,
  both of which close the card and end the wait by rule 2:
  - `neo.todo.continue {message}` with the human's words. When the step
    has a card wait, sending the worker on retires the open cards whose
    `todoId` is this step ("Neo sent the worker on.") before it writes
    `doing` (`completeFollowUp`, `storage/repositories/neo-todo-session-repository.ts:214-218`,
    which reads `needs-human` today). If another card still names the step,
    rule 1 keeps it waiting.
  - `neo.question.retire {reason}` quoting the human, for a card with no
    worker behind it. The retire gate that refuses a card a `needs-human`
    step waits on (`question-operations.ts:989`) loses that case; its
    `onlyThisCard` case and the human-work-decision gate stay.

A human work decision (`isHumanWorkDecision`, plan sign-off) is never
closed by Neo; free chat about it leaves it open until the human answers
on the card or quotes it.

### 5. The `already_waiting` gates go

A step may hold a card and a hold together (four-states rule 4). The three
refusals of a hold or wait on a step a card already names go:
`requireNeoHoldCardClear` (`todo-operations.ts:492-499`, called at `:746`
and `:849`) and the `already_waiting` branch of `planNeoHoldCard`
(`daemon-cards.ts:267-268`).

## Every reader and writer of the deleted facts

Each row is a production site on `dev`; tests that pin these values change
in the same slice as their site.

| Site                                                                             | Today                                                         | After                                                               | Slice |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------- | ----- |
| `question-operations.ts:101-113` `stageNeoWorkerQuestion`                        | writes `blocked/needs-human`                                  | writes `report` only (rule 3)                                       | 4b    |
| `question-operations.ts:238-250` `storeWorkerReport`                             | writes `blocked/needs-human` after the card                   | writes `report`; the card sets the wait (rule 2)                    | 4b    |
| `question-operations.ts:983-994` `neo.question.retire`                           | refuses when the step is `needs-human`                        | that case goes (rule 4)                                             | 4b    |
| `worker-blocker.ts:84-133` final-line blocker                                    | writes `blocked/needs-human`                                  | writes `report` and the nudge record (rule 3)                       | 4b    |
| `turn-report.ts:121` relay hint                                                  | reads stored `needs-human`                                    | reads the parsed final line                                         | 4b    |
| `question-answer-delivery.ts:68` deliver gate                                    | requires `needs-human`                                        | requires an open, still-assigned step (rule 3)                      | 4b    |
| `question-answer-delivery.ts:296` resume loop                                    | recomputes `needs-human` steps                                | deleted; the answer transaction ends the wait                       | 4b    |
| `todo-runner.ts:1311-1348` `waitOnHuman`, called at `:2055`                      | flips `doing` ⇄ `blocked/question`                            | deleted; rule 1 does it at write time                               | 4b    |
| `todo-runner.ts:1356-1361`, `:1381-1393` `follow`                                | skips `waiting`; retires the card of a `needs-human` step     | follows card waits; retires on a card wait (rule 3)                 | 4b    |
| `todo-runner.ts:146-148` `isNeoTodoStartable`                                    | `todo` or `blocked/question`                                  | `todo`                                                              | 4b    |
| `todo-state.ts:77-185` `decideTodoState`                                         | keeps `needs-human` (`:80-103`); sets `question` (`:144-157`) | both branches go; rule 1 added                                      | 4b    |
| `todo-state.ts:41-50` `neoTodoPlace`                                             | treats `blocked/question` as queued or running                | that case goes                                                      | 4b    |
| `todo-state.ts:52-61` `neoAskQuestionHolds`                                      | includes `blocked/question`                                   | unstarted `todo` or `blocked` only                                  | 4b    |
| `todo-state.ts:63-70` `neoTodoAwaitsHuman`, `:12` and `:183` `questionOpen`      | feeds `waitOnHuman` and `startNext`                           | deleted; `cardOpen` replaces it, `startNext` needs `state: 'todo'`  | 4b    |
| `neo-ask-todo-repository.ts:932-975` `stateFacts`                                | `triagePending`, `answerPending` for `needs-human`            | deleted; `cardOpen` added                                           | 4b    |
| `neo-ask-todo-repository.ts:1049` `writeTodo` claim, `:1077` `claimStart`        | claims `todo` or `blocked/question`                           | claims `todo`                                                       | 4b    |
| `neo-ask-todo-repository.ts:1145-1147` `retireByCheck`                           | recomputes `question`/`needs-human` steps                     | deleted; `retireQuestion` recomputes                                | 4b    |
| `neo-ask-todo-repository.ts:1225-1264`, `:1293-1382`, `:1483-1495` card writes   | no step write on open; none on close                          | recompute the card's steps (rule 2)                                 | 4b    |
| `neo-todo-session-repository.ts:214-218` `completeFollowUp`                      | retires the step's card on `needs-human`                      | on a card wait (rule 4)                                             | 4b    |
| `neo-todo-session-repository.ts:340` launch candidates                           | `todo` or unstarted `blocked/question`                        | `todo`                                                              | 4b    |
| `neo-todo-session-repository.ts:475` `claimNudge`                                | refuses a covered step                                        | refuses a `waiting` step                                            | 4b    |
| `todo-start-gate.ts:39-41` `neoTodoWaitReason`                                   | refuses a covered step with `question_open`                   | that case goes; the card wait refuses as `todo_waiting` (`:35-36`)  | 4b    |
| `todo-start-gate.ts:54-58` `neoTodoCancellationPending`                          | `todo`, or unstarted `blocked/question` or `check`            | `question` becomes `waiting`                                        | 4b    |
| `daemon-cards.ts:165-177` `covers`                                               | daemon cards cover `question`/`needs-human` steps             | `question`/`needs-human` become `waiting`, so the prune keeps them  | 4b    |
| `ask-entries.ts:109-113` `NEO_OWNED_BLOCKERS`                                    | counts `needs-human` as Neo's                                 | `needs-human` goes                                                  | 4c    |
| `attention/owner.ts:66-69`, `answerPending`, `cardClosedAt`, reason `unanswered` | tier 6 reads the stored blocker                               | deleted with their feed at `neo-todo-session-repository.ts:400-411` | 4c    |
| `block-cards.ts` `planNeoBlockCards`                                             | reads both blockers; no caller on `dev`                       | deleted (four-states slice 5 moves here; it no longer compiles)     | 4c    |
| `todo-operations.ts:441-452` `NeoTodoSchema.blockedBy`                           | lists both values                                             | both go                                                             | 4c    |
| `shared/src/types/neo-ask.ts:99-108` `NeoTodoBlocker`                            | lists both values                                             | both go                                                             | 4c    |
| `web/src/neo/todo-controls.ts:16-23` `neoTodoHoldable`                           | `blocked/question` and `needs-human` are holdable             | `blocked/waiting` is holdable                                       | 4c    |
| `todo-operations.ts:492-499`, `:746`, `:849`; `daemon-cards.ts:267-268`          | `already_waiting` refusals                                    | deleted (rule 5)                                                    | 4d    |

Readers of open cards that stay, because they read the card for display,
counts or reports rather than to pause the step: `nextStepOwner` tier 1
(`covered`), `neoStepPlace` and `neoStepParked` (`human-queue.ts`),
`neoHumanQueue` (`human-queue.ts:131`), the attention read
(`service.ts:428`), the turn-report skip (`todo-runner.ts:1294`,
`turn-report-plan.ts:29`), `neoAskEntryState` and `neoTodoHeldBy`
(`ask-entries.ts:74`, `:90-107`). Migration `m457` names `needs-human` in
history and is not edited.

## Slices

Each slice is off fresh `dev`, under about 300 production lines, and ships
alone. 4b is one change because it switches every writer and reader of the
two blockers together; splitting it would run both paths side by side.

### 4a. Pin (tests only)

Pin today's behaviour that must survive, as daemon tests that pass on `dev`:
a relayed worker question whose button answer reaches the worker and resumes
the step; a quoted chat answer on a relayed question; `neo.todo.continue`
retiring the worker's card; a hold card's Start and a pause card's Resume;
an unstarted step covered by a card that starts after the answer.

- Acceptance: the tests pass on `dev` and fail if the answer, the resume or
  the card retirement is removed.
- Verify: `worker-question-answer-delivery.ts`, `question-hold.ts` and
  `waiting-from-cards.sh` in the verify skill pass unchanged.

### 4b. Wire: cards set the wait (about 250 lines, most deleted)

Rules 1-4 and every row marked 4b. The two values stay in the types so
old rows still parse; no code writes or reads them.

- Acceptance:
  - Opening a card about a `doing` or `todo` step leaves it `blocked/waiting`
    with a card wait in the same transaction; a test aborts the transaction
    after the insert and finds neither the card nor the wait.
  - Answering or retiring the last card returns it to `doing` (started) or
    `todo` (not started) in the same transaction, before any card action
    runs; a hold card's Start and a pause card's Resume still work.
  - A step with two open cards stays waiting when one closes and resumes
    when both have.
  - A worker's `Blocked (needs_human)` line, a worker report and a relayed
    question store no `question` or `needs-human` blocker. The relayed
    answer reaches the worker; the step is `doing` afterwards.
  - Free chat: a quoted reply closes the card and ends the wait; unquoted
    chat leaves it waiting until Neo continues the step or retires the card.
  - A condition wait, or a hold, that ends while a card is open leaves a
    card wait; four-states places the step as Waiting on the human, or Set
    aside when every card is parked.
  - No `blocked_by` of `question` or `needs-human` is written by any test.
- Verify: extend `worker-question-answer-delivery.ts` to read the todo row
  after relay (`blocked/waiting`, no `needs-human`) and after the answer
  (`doing`); run `waiting-from-cards.sh` and `question-hold.ts`; open a card
  on a running step in the web UI (`human-queue-web.sh`) and see it under
  "you", then answer it and see the step back under working.
- Before merge: open live-daemon rows with `blocked_by` `question` or
  `needs-human` are fixed by hand (four-states: no data migration).

### 4c. Delete the leftovers

The rows marked 4c: the two values leave `NeoTodoBlocker` and
`NeoTodoSchema`, so the compiler finds any reader left behind; owner tier 6
and its facts; `planNeoBlockCards`; the `needs-human` count; the web
holdable check.

- Acceptance: `rg "needs-human|blockedBy === 'question'"` finds only
  migrations; `bun run check` passes.
- Verify: `human-queue.ts` and `human-queue-web.sh` pass; a held step shows
  the hold control in the web UI.

### 4d. Allow a hold beside a card

Rule 5.

- Acceptance: holding a step a card names succeeds; the step is Set aside
  when its cards are parked, else Waiting on the human; answering the card
  leaves it held, and releasing the hold then resumes it. Holding first and
  opening a card second ends the same way.
- Verify: `todo-hold-waits.ts` gains the card-then-hold case and passes.

## What the direction note asked that this design does not do

The note above this design asked for the human's hold to become a wait, for
hold and pause cards to go, and for `neoTodoCovered` and the `human` owner
to stop existing. The signed four-states design keeps `blockedBy: 'held'`
(its storage table), keeps Waiting on the human as tier 1 read from open
cards, and does not touch hold or pause cards, so slice 4 keeps all three.
`neoTodoCovered` stays as a display fact and as the input to rule 1; it no
longer pauses anything by itself. `dependsOn` stays apart.

## Acceptance for slice 4 as a whole

- No code writes `question` or `needs-human` to `blockedBy`, and no reader
  depends on them.
- A step waits on the human exactly while an open card names it, and the
  card's open and close transactions start and end that wait.
- A step with several cards, a card and a hold, or a card and a condition
  wait resumes only when all have ended, and shows one four-states state
  throughout.
- A worker question reaches the human only through a card, and the answer
  reaches the worker whether the human uses the card or quotes it in chat.
