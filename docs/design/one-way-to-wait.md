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
card is still open. This keeps the four-states storage: `held` and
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
   `held` or `waiting` for anything but `held`, `waiting`, `failure`,
   `done` or `removed`: the patch becomes `state: 'blocked'`, `blockedBy:
'waiting'`, `wait: { since: now }`, `blockedReason: 'Waiting for the
human to answer.'`, `nextAction: 'Answer the card.'`.
2. Not `cardOpen`, the step has a card wait, and the write changes
   nothing else: the patch becomes `todo` when the step has not started,
   else `doing`. Leaving `blocked` already clears `blockedBy`, `wait` and
   the reasons (`writeTodo`, `neo-ask-todo-repository.ts:1033-1041`).
3. Otherwise the patch is unchanged. A step blocked by `failure`, `check`,
   `environment`, `stalled` or `worker` keeps that blocker while a card is
   open: the card shows first (four-states tier 1), and when Neo or the
   human clears the blocker while the card is still open, part 1 turns the
   step into a card wait.

Part 3 means a card can name a step whose stored blocker is not
`waiting`. Two gates therefore keep reading open cards directly, as they
do today, so such a step is never nudged or started while its card is
open. They are the **effective card wait**:

- `claimNudge` (`storage/repositories/neo-todo-session-repository.ts:475`)
  keeps refusing any step an open card names, whatever its blocker.
- The start gate `neoTodoWaitReason` (`todo-start-gate.ts:39-41`) keeps
  refusing such a step with `question_open`, whatever its blocker. It stays
  the one start refusal for a card, so `claimStart` and the launcher need
  no card check of their own.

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
  `plan.released` (`:1493`).

#### Every direct todo write

Rule 1 holds only if every write of a step's state passes through
`decideTodoState`. These are all the writes to `neo_todos` on `dev`
outside schema migrations:

| Write                                                                | Today                                                  | After                                                                                |
| -------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `updateTodo`, `recompute`, `commitState`, `claimStart` (`:977-1092`) | through `recomputeTodoState`                           | unchanged; rule 1 applies                                                            |
| `answerQuestion` effects (`:1327`)                                   | `writeTodo` directly, for removed-prerequisite answers | `commitState(todo.id, patch, …)` after `changeQuestion`, in the same transaction     |
| `rewriteCard` released steps (`:1493`)                               | `writeTodo(todo, { state: 'todo' })`                   | `commitState(todo.id, {}, …)` in the prune's transaction                             |
| `insertTodo` (`:886-925`)                                            | inserts `todo` with no recompute                       | unchanged; a card's `todos` is fixed when it opens, so no open card names a new step |
| `neo-plan-check-worker.ts:52`, `:62`, `:81`                          | write `remaining_json` and `plan_check_json` only      | unchanged; they never touch state or `blocked_by`                                    |

`writeTodo` (`:1026-1079`) is then called only from the recompute paths.
4b adds a test for each changed row. A removed-prerequisite answer on a
step that another card names leaves the step waiting. A transaction that
throws after the card write leaves neither the card nor the step change.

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

#### Deferred answer delivery

A relayed question's answer goes to the worker only when the step has no
wait left. Answering one card while a second card, a hold or a condition
wait remains must not send work to the worker.

- **Record:** the answer route is already durable. It lives on the card row
  (`worker_answers_json`), and a route is `pending` from the answer until
  the worker accepts it (`storage/repositories/neo-question-answer-repository.ts:119-134`).
  Nothing new is stored.
- **Gate:** `neo.question.deliverAnswer` (`question-answer-delivery.ts:63-77`)
  sends only when the ask is open, the step is still assigned to the
  asking session, the step is `todo`, `doing` or `blocked` by something
  other than `held` or `waiting`, and no open card names it. Otherwise it
  returns without claiming the route, which stays `pending`. This replaces
  the `needs-human` test, and the trailing `resume` loop (`:296`) goes.
- **Wake and retry:** `deliverQuestionAnswers()` with no card id retries
  every pending route. It runs on each `neo.work.driver.refresh` job, which
  re-queues itself 60 seconds ahead (`driver-refresh.ts:7-25`,
  `service.ts:1582-1583`). So whatever ends the last wait (the last card,
  the hold's release or the condition sweep), the answer is sent within
  about a minute. When the answered card was the step's only wait, the
  answer path sends it at once (`question-operations.ts:1036`,
  `operations.ts:822`).
- **Restart before the claim:** suppose the daemon restarts after the
  answer commits but before delivery claims the route. The route stays
  `pending` with no receipt on the card row, and the refresh job stays in
  `job_queue`. The first refresh after start sends the answer.
- **Restart after the send:** the route already holds its claim key. The
  first refresh finds the `[worker-answer:…]` marker in the worker's inputs
  (`question-answer-delivery.ts:140-187`) and accepts the route without a
  second send.
- **Known limitation, already on `dev` and outside slice 4:** delivery
  saves its claim key (`question-answer-delivery.ts:126`) before calling
  `work.send` (`:129`). If the daemon stops between the two, the route
  stays `pending` with a key but nothing was sent:
  - On a later refresh the claim fails, because the route already has a
    key (`neo-question-answer-repository.ts:90`).
  - For a `hyperneo` worker, delivery sends again with the same idempotency
    key (`question-answer-delivery.ts:128`).
  - For any other adapter, delivery only looks for the marker and never
    sends again, so the answer is lost.

  Slice 4 neither causes nor widens this window: the deferred gate runs
  before the claim. Slice 4 does not fix it. It only keeps the step from
  hiding: see the next bullet. A fix that is safe for an uncertain send
  needs each adapter's idempotency rules, so it is its own change.

- **While pending:** owner tier 6 becomes "an unclaimed pending answer
  route and no other wait: Working, the daemon". It reads `answerPending`
  (`attention/owner.ts:66-69`), which is fed at
  `storage/repositories/neo-todo-session-repository.ts:378` and now counts
  only routes whose `receipt` is still null. Neo is not asked to continue a
  worker the daemon is about to answer. A claimed route that was never
  accepted is not counted, so a step stuck in the window above falls to
  the later tiers: Neo's turn once its worker is idle. Neo is told of the
  answer when it is given (`question-operations.ts:1035`) and can send the
  words itself with `neo.todo.continue`.

4b adds these tests:

- Two cards on one step: answering one sends nothing; answering the other
  sends the answer.
- Answering while the step is held sends nothing; releasing the hold sends
  it on the next refresh.
- Answering during a condition wait sends nothing; meeting the condition
  sends it.
- The same three cases with a quoted chat reply instead of a button.
- A restart after the answer commits and before the claim sends it exactly
  once.
- A restart after the send accepts the route on the next refresh with no
  second send.
- A crash right after the claim, before the send: for a non-`hyperneo`
  worker, the step is Neo's turn once the worker is idle, not the daemon's.
  The test pins the known limitation and fails once a later fix delivers
  the answer.

When the worker moves on without the answer, the runner's `follow` today
retires its card for a `needs-human` step (`todo-runner.ts:1381-1393`).
That branch keeps its other tests (the worker's turn question is gone and
no answer is pending) and replaces `needs-human` with: the step has a card
wait. It retires the open cards whose `todoId` is the step, which ends the
wait by rule 2, so its own `state: 'doing'` write goes. `follow` today skips
`held` and `waiting` steps (`todo-runner.ts:1356-1361`); it now skips only
`held` and condition waits, so it keeps following a worker whose step
waits on a card.

Today a card does not stop a running worker's step from being `doing`
(`waitOnHuman` flips it only once the worker is idle). After 4b the step is
a card wait at once. These runner readers treat a card wait as `doing`, so
progress, questions and reports from a worker that keeps running are not
lost while the card is open:

- `follow`'s early return (`todo-runner.ts:1394-1395`) skips `blocked`
  steps except `worker` and `stalled`. It now also lets a card wait
  through. It records progress, notes `needs_you` and writes the report
  (`:1396-1428`). Those writes ask for `state: 'doing'`, and rule 1 keeps
  the step a card wait while the card is open.
- `noteTurnQuestion` (`todo-runner.ts:1063-1072`) notes a worker's
  structured turn question only for a `doing` or `blocked/worker` step. It
  now also accepts a card wait, so a worker asking a question while the
  card is open still reaches Neo (`noteNeedsYou`, `:1077-1086`).
- `claimNeedsYou` (`storage/repositories/neo-todo-session-repository.ts:238-247`)
  handles a plain `needs_you` status with no turn question. It accepts
  only `doing` or `blocked/worker`, and now also a card wait.
- The final-line blocker's scope gate (`worker-blocker.ts:53-54`) refuses
  `held` and `waiting`. It now refuses `held` and condition waits only. A
  card wait passes, so a worker's `Blocked (…)` line while its card is open
  still saves its report and nudge record (rule 3).
- The work queue's `running` set (`queueFacts`,
  `storage/repositories/neo-todo-session-repository.ts:318-320`) holds only
  `doing` steps. It now also holds a started card wait. Otherwise the
  queue's total and per-group counts miss a live worker, and another step
  could start on the same worker or past the limit.
- The `awaitingReports` sweep (`todo-runner.ts:2027-2035`) settles only
  `doing` steps and sends every other step to the turn-report candidates.
  It now settles a card wait too.
- The settle `transition` (`todo-runner.ts:1110-1116`) refuses unless the
  stored state is `doing`. It now also accepts a card wait. It keeps its
  concurrency check: `updatedAt` must still equal the value the settle read
  (`:1112`), so a card that opens or closes mid-settle makes it refuse.
  Today a refused transition returns normally, and the sweep's
  `whenChanged` then marks the worker's status as seen
  (`todo-runner.ts:2015-2025`, `worker-status-gate.ts:8-9`). If that status
  never changes again, the settle never runs again. So `settle` now reports
  a refused transition to the sweep, and `whenChanged` does not mark that
  status as seen. The next sweep retries the settle. The patch
  (`planNeoTodoSettled`, `:289-295`) goes through rule 1:
  - a report keeps the step a card wait;
  - a failure becomes `blocked/failure`, which rule 1 part 1 lets through,
    so a failed worker is not hidden behind the card;
  - a passing check still closes the step, because rule 1 never blocks
    `done`.
- `returnReport` (`todo-runner.ts:1118-1121`) tells Neo of the new state
  unless the step is `doing` with a check. A card wait with a check is
  treated like `doing`, so Neo hears what it hears today.
- `planNeoTodoCheck` (`todo-runner.ts:305`) returns nothing for any
  `held` or `waiting` step, so the `check` sweep (`:1130-1159`) could not
  record a failed check under an open card. It now returns nothing only for
  `held` and condition waits. For a card wait, a failed check becomes
  `blocked/failure`, which rule 1 lets through, and `noteState` tells Neo.
  A blocked check stays a card wait, and a passing check closes the step
  (`:303-304`, unchanged).

4b adds a test for each of these:

- A worker finishes with a report while its card stays open: the report
  is saved, the step stays a card wait, and Neo is told as for a `doing`
  step.
- A worker fails while its card is open: the step is `blocked/failure`.
- A step's check fails while its card is open: the step is
  `blocked/failure` and Neo is told.
- While its card is open, a worker's plain `needs_you` status is noted to
  Neo once, and its `Blocked (needs_human)` line saves its report.
- A started step waiting on a card still counts in the queue's `running`
  set, so no other step starts on its worker.
- A started worker has a synced status that does not change again. Its
  card opens or closes while its settle is in flight, so the transition is
  refused. The next sweep settles it.
- A worker's structured turn question while its card is open is noted to
  Neo once.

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

A step may hold a card and a hold together (four-states rule 4). The four
refusals of a hold or wait on a step a card already names go:
`requireNeoHoldCardClear` (`todo-operations.ts:492-499`, called at `:746`,
`:849` and `storage/repositories/neo-todo-mutation-planning.ts:137`) and
the `already_waiting` branch of `planNeoHoldCard`
(`daemon-cards.ts:267-268`).

## Every reader and writer of the deleted facts

Each row is a production site on `dev`; tests that pin these values change
in the same slice as their site.

| Site                                                                                                         | Today                                                         | After                                                               | Slice |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------- | ----- |
| `question-operations.ts:101-113` `stageNeoWorkerQuestion`                                                    | writes `blocked/needs-human`                                  | writes `report` only (rule 3)                                       | 4b    |
| `question-operations.ts:238-250` `storeWorkerReport`                                                         | writes `blocked/needs-human` after the card                   | writes `report`; the card sets the wait (rule 2)                    | 4b    |
| `question-operations.ts:983-994` `neo.question.retire`                                                       | refuses when the step is `needs-human`                        | that case goes (rule 4)                                             | 4b    |
| `worker-blocker.ts:84-133` final-line blocker                                                                | writes `blocked/needs-human`                                  | writes `report` and the nudge record (rule 3)                       | 4b    |
| `turn-report.ts:121` relay hint                                                                              | reads stored `needs-human`                                    | reads the parsed final line                                         | 4b    |
| `question-answer-delivery.ts:63-77` deliver gate                                                             | requires `needs-human`                                        | requires an assigned step with no wait left (rule 3)                | 4b    |
| `question-answer-delivery.ts:296` resume loop                                                                | recomputes `needs-human` steps                                | deleted; the answer transaction ends the wait                       | 4b    |
| `attention/owner.ts:66-69` tier 6, reason `unanswered`, `cardClosedAt`                                       | reads the stored blocker                                      | a pending route is the daemon's; `unanswered` and `cardClosedAt` go | 4b    |
| `neo-todo-session-repository.ts:400-411` owner facts                                                         | feeds `answerPending` and `cardClosedAt`                      | feeds `answerPending` only                                          | 4b    |
| `todo-runner.ts:1311-1348` `waitOnHuman`, called at `:2048`                                                  | flips `doing` ⇄ `blocked/question`                            | deleted; rule 1 does it at write time                               | 4b    |
| `todo-runner.ts:1356-1361`, `:1381-1393` `follow`                                                            | skips `waiting`; retires the card of a `needs-human` step     | follows card waits; retires on a card wait (rule 3)                 | 4b    |
| `todo-runner.ts:1394-1395` `follow` progress and report                                                      | returns for `blocked` except `worker`/`stalled`               | also passes a card wait (rule 3)                                    | 4b    |
| `todo-runner.ts:2027-2035` `awaitingReports` settle                                                          | settles only `doing`                                          | settles `doing` or a card wait (rule 3)                             | 4b    |
| `todo-runner.ts:1110-1116` settle `transition`                                                               | refuses unless `doing`; same-`updatedAt` check                | also a card wait; check kept (rule 3)                               | 4b    |
| `todo-runner.ts:1118-1121` `returnReport`                                                                    | notes unless `doing` with a check                             | a card wait counts as `doing` (rule 3)                              | 4b    |
| `todo-runner.ts:1063-1072` `noteTurnQuestion`                                                                | only `doing` or `blocked/worker`                              | also a card wait (rule 3)                                           | 4b    |
| `neo-todo-session-repository.ts:238-247` `claimNeedsYou`                                                     | only `doing` or `blocked/worker`                              | also a card wait (rule 3)                                           | 4b    |
| `worker-blocker.ts:53-54` scope gate                                                                         | refuses `held` and `waiting`                                  | refuses `held` and condition waits (rule 3)                         | 4b    |
| `neo-todo-session-repository.ts:318-320` `queueFacts` `running`                                              | only `doing`                                                  | `doing` or a started card wait (rule 3)                             | 4b    |
| `todo-runner.ts:305` `planNeoTodoCheck`                                                                      | no patch for `held` or `waiting`                              | no patch for `held` or condition waits (rule 3)                     | 4b    |
| `todo-state.ts:77-185` rule 1 exits                                                                          | —                                                             | a card wait may become `failure` (rule 1)                           | 4b    |
| `todo-runner.ts:146-148` `isNeoTodoStartable`                                                                | `todo` or `blocked/question`                                  | `todo`                                                              | 4b    |
| `todo-state.ts:77-185` `decideTodoState`                                                                     | keeps `needs-human` (`:80-103`); sets `question` (`:144-157`) | both branches go; rule 1 added                                      | 4b    |
| `todo-state.ts:41-50` `neoTodoPlace`                                                                         | treats `blocked/question` as queued or running                | that case goes                                                      | 4b    |
| `todo-state.ts:52-61` `neoAskQuestionHolds`                                                                  | includes `blocked/question`                                   | unstarted `todo` or `blocked` only                                  | 4b    |
| `todo-state.ts:63-70` `neoTodoAwaitsHuman`, `:12` and `:183` `questionOpen`                                  | feeds `waitOnHuman` and `startNext`                           | deleted; `cardOpen` replaces it, `startNext` needs `state: 'todo'`  | 4b    |
| `neo-ask-todo-repository.ts:932-975` `stateFacts`                                                            | `triagePending`, `answerPending` for `needs-human`            | deleted; `cardOpen` added                                           | 4b    |
| `neo-ask-todo-repository.ts:1049` `writeTodo` claim, `:1081` `claimStart`                                    | claims `todo` or `blocked/question`                           | claims `todo`                                                       | 4b    |
| `neo-ask-todo-repository.ts:1145-1147` `retireByCheck`                                                       | recomputes `question`/`needs-human` steps                     | deleted; `retireQuestion` recomputes                                | 4b    |
| `neo-ask-todo-repository.ts:1225-1264`, `:1293-1382`, `:1483-1495` card writes                               | no step write on open; none on close                          | recompute the card's steps (rule 2)                                 | 4b    |
| `neo-ask-todo-repository.ts:1327` answer effects                                                             | `writeTodo` directly                                          | `commitState` in the same transaction (rule 2)                      | 4b    |
| `neo-todo-session-repository.ts:214-218` `completeFollowUp`                                                  | retires the step's card on `needs-human`                      | on a card wait (rule 4)                                             | 4b    |
| `neo-todo-session-repository.ts:340` launch candidates                                                       | `todo` or unstarted `blocked/question`                        | `todo`                                                              | 4b    |
| `todo-start-gate.ts:54-58` `neoTodoCancellationPending`                                                      | `todo`, or unstarted `blocked/question` or `check`            | `question` becomes `waiting`                                        | 4b    |
| `daemon-cards.ts:165-177` `covers`                                                                           | daemon cards cover `question`/`needs-human` steps             | `question`/`needs-human` become `waiting`, so the prune keeps them  | 4b    |
| `ask-entries.ts:109-113` `NEO_OWNED_BLOCKERS`, `:117-131` `neoWorkCounts`                                    | counts `needs-human` as Neo's                                 | `needs-human` goes                                                  | 4b    |
| `prompts/src/neo/tools/neo.snapshot.md` `neoUnhandled`                                                       | says it counts `needs-human`                                  | says stalled or environment                                         | 4b    |
| `web/src/neo/todo-controls.ts:16-23` `neoTodoHoldable`                                                       | `blocked/question` and `needs-human` are holdable             | `blocked/waiting` is holdable                                       | 4b    |
| `block-cards.ts` `planNeoBlockCards`                                                                         | reads both blockers; no caller on `dev`                       | deleted (four-states slice 5 moves here; it no longer compiles)     | 4c    |
| `todo-operations.ts:441-452` `NeoTodoSchema.blockedBy`                                                       | lists both values                                             | both go                                                             | 4c    |
| `shared/src/types/neo-ask.ts:99-108` `NeoTodoBlocker`                                                        | lists both values                                             | both go                                                             | 4c    |
| `todo-operations.ts:492-499`, `:746`, `:849`; `neo-todo-mutation-planning.ts:137`; `daemon-cards.ts:267-268` | `already_waiting` refusals                                    | deleted (rule 5)                                                    | 4d    |

After 4b, a worker question with no card is no longer in `neoUnhandled`.
It is Neo's turn (`idle_worker`) and reaches Neo through the turn report
and the step list of #12193.

Readers of open cards that stay:

- The two gates of the effective card wait (rule 1): `claimNudge`
  (`neo-todo-session-repository.ts:475`) and `neoTodoWaitReason`
  (`todo-start-gate.ts:39-41`).
- The unapproved list (`neo-todo-session-repository.ts:436-443`) keeps
  skipping a step an open card names. It feeds the `todo.unworked`
  attention for unapproved steps (`attention/sweep.ts:135-143`), so Neo is
  not told to review a step that is already in front of the human. It is
  unchanged.
- The rest read the card for display, counts or reports rather than to
  pause the step: `nextStepOwner` tier 1
  (`covered`), `neoStepPlace` and `neoStepParked` (`human-queue.ts`),
  `neoHumanQueue` (`human-queue.ts:131`), the attention read
  (`service.ts:428`), the turn-report skip (`todo-runner.ts:1294`,
  `turn-report-plan.ts:29`), `neoAskEntryState` and `neoTodoHeldBy`
  (`ask-entries.ts:74`, `:90-107`).

Migrations `m457` (`needs-human`) and `m502` (`blocked_by = 'question'`)
name the values in history and are not edited.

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

Rules 1-4 and every row marked 4b, about 280 changed lines, most of them
deletions. Between 4b and 4c the two values stay in `NeoTodoBlocker` and
`NeoTodoSchema`, so a row from before the repair still parses. No code
writes them, and the only reader left is `planNeoBlockCards`, which has no
caller. So 4b is safe to ship alone.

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
  - While a card is open, a step under it that is blocked by `failure`,
    `check`, `environment`, `stalled` or `worker` is neither nudged nor
    started.
  - The deferred-delivery and direct-write tests in rules 2 and 3 pass.
  - No `blocked_by` of `question` or `needs-human` is written by any test.
- Verify: extend `worker-question-answer-delivery.ts` to read the todo row
  after relay (`blocked/waiting`, no `needs-human`) and after the answer
  (`doing`); run `waiting-from-cards.sh` and `question-hold.ts`; open a card
  on a running step in the web UI (`human-queue-web.sh`) and see it under
  "you", then answer it and see the step back under working. In
  `worker-question-answer-delivery.ts`, open a second card on the relayed
  step, answer the relayed card and read the worker's transcript: no
  answer. Answer the second card and run one refresh: the answer arrives
  once. Restart the daemon between an answer and its refresh: the answer
  still arrives once.
- Deploy: follow the [legacy-row repair](#legacy-rows).

### 4c. Delete the leftovers

The rows marked 4c. The two values leave `NeoTodoBlocker` and
`NeoTodoSchema`, so the compiler finds any reader left behind, and
`planNeoBlockCards` goes. Nothing here changes behaviour.

- Before merge: run the post-deploy count from the
  [legacy-row repair](#legacy-rows) again on the live daemon. It must be
  zero, so no stored row fails the narrower schema.
- Acceptance: the check looks only for code that reads or writes the
  stored blocker. In production code under `packages`, it searches for
  `blockedBy` or `blocked_by` compared with, or set to, `'question'` or
  `'needs-human'`, and for either value in a `NeoTodoBlocker` or
  `blockedBy` enum. It finds nothing outside
  `packages/daemon/src/storage/schema`, which holds `m457` and `m502`.

  The worker-blocker parser keeps its `needs-human` kind
  (`worker-blocker.ts:10`, `:24`, `:85`, `:106`, `:131`). That kind is the
  parsed `Blocked (needs_human)` line of rule 3, not a stored blocker, so
  it stays and the check does not count it. Tests that still name the
  stored values pinned legacy-row parsing, and they go in this slice.
  `bun run check` passes.

- Verify: `human-queue.ts` and `human-queue-web.sh` pass.

### 4d. Allow a hold beside a card

Rule 5.

- Acceptance: holding a step a card names succeeds; the step is Set aside
  when its cards are parked, else Waiting on the human; answering the card
  leaves it held, and releasing the hold then resumes it. Holding first and
  opening a card second ends the same way.
- Verify: `todo-hold-waits.ts` gains the card-then-hold case and passes.

## Legacy rows

There is no data migration. Rows written before 4b keep `blocked_by`
`question` or `needs-human` until they are repaired by hand, once, as part
of deploying 4b. The rows are counted fresh at repair time; no count is
assumed in advance.

1. **Quiesce.** Stop the daemon before the count, and keep it stopped
   until the 4b build starts, so no new legacy value is written in between.
2. **Back up.** Copy the database with SQLite `.backup` to a dated file and
   keep it.
3. **Audit.** Select every `neo_todos` row whose `blocked_by` is `question`
   or `needs-human`, on any ask. Record for each row:
   - `id`, `ask_id` and the ask's status;
   - `state`, `started_at`, `blocked_by`, `blocked_reason`, `next_action`,
     `report`, `wait_json`, `hold_json` and `updated_at`;
   - each open card whose `todos` names the row, with its answer routes and
     their states.

   Save this to an audit file outside the repository, with the expected
   result for each row.

4. **Repair.** Use one transaction, and change only `state`, `blocked_by`,
   `wait_json`, `blocked_reason` and `next_action`:
   - a row an open card names becomes a card wait: `blocked`, `waiting`,
     `wait_json` `{"since": updated_at}`, and rule 1's reason and next
     action;
   - any other row becomes `doing` if it started, else `todo`, with the
     blocker columns null.

   No row is deleted, and `report`, cards, routes and history are
   untouched. The audit file holds the old values, so each row can be
   restored from it or from the backup.

5. **Start and check.** Start the 4b build, then confirm:
   - the count of the two values is zero;
   - each audited row's four-states place matches the audit;
   - each of their pending routes is either delivered, or still pending
     behind a wait the step still has.

## What the direction note asked that this design does not do

The note above this design asked for the human's hold to become a wait, for
hold and pause cards to go, and for `neoTodoCovered` and the `human` owner
to stop existing. The four-states design keeps `blockedBy: 'held'`
(its storage table), keeps Waiting on the human as tier 1 read from open
cards, and does not touch hold or pause cards, so slice 4 keeps all three.
`neoTodoCovered` stays in three roles. It is a display fact, the input to
rule 1, and the read in the two gates of the effective card wait. Those
gates matter only for a step whose stored blocker is not already
`waiting`. `dependsOn` stays apart.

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
