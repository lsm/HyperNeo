# Work that can go on never stops silently

Status: proposal. Design only; no code in this PR. Builds on
[One way for a step to wait](one-way-to-wait.md),
[One card per waiting Codex turn](codex-live-card-lifecycle.md) and
[Todo state from facts](todo-state-from-facts.md). Paths are under `packages/daemon/src/`.

## In short

Work that could go on sometimes stops and nobody is told. Most of the machinery to prevent
this exists; some cases never reach it. This design sends them through the existing pipelines
and deletes the side paths they used.

| Case | Today | After |
|---|---|---|
| Claude Code pauses on a permission prompt | one chat note, or nothing if the step waits | one linked card, retired when the prompt goes away |
| Neo sets a timer on a step whose worker is at a prompt | accepted; the step sleeps until the timer ends | refused; Neo relays the prompt as a card |
| Claude Desktop restarts in the middle of a turn | the worker stays idle | the worker is told to carry on, once |
| Neo's copy of a worker's status | two copies that can disagree | one copy, one writer |
| A pull request nobody looks after | told once, or never | Neo is told three times that day; the next day the human gets a card |
| An issue a worker filed and nobody took | never looked at | Neo is told twice that day; the next day the human gets a card |

Every decision is a pure function of facts handed in. Reads and writes are stages of the
pipeline that already owns the path. Six pure functions and one pipeline are new.

## Why this happens

A step moves from paused to running only if something notices that its reason to pause is gone.
Three readers each cover part of that:

- `neo-todo-follow` (`lib/neo/todo-runner.ts`) reads a blocked step's worker, but skips a step
  that waits on a time or a condition. That is right: such a wait says what it waits for.
- `neo.todo.continue-cut-turn` continues a cut turn, but only for a `doing` step.
- The report sweep reads a waiting step's worker, but only looks for finished turns. A turn cut
  in the middle never finishes.

So a step on a bare timer, whose worker is at a prompt, is invisible to all three. The first
wrong decision is not in those readers. It is that the prompt never became a card, so Neo had to
invent a timer for it.

Making `neo-todo-follow` watch every waiting step is the wrong fix. `neo.todo.wait` itself stops
a running worker, so "the worker changed state" would end ordinary waits for a merge.

## 1. Claude prompts become questions

Codex, Copilot and ACP report a native prompt as a `turnQuestion`. Codex and Copilot also set
`answerInApp`. Neo then relays it as a card, the card makes the step wait, and `endTurnQuestion`
retires the card in one transaction once the prompt is gone. Claude Desktop and Claude CLI return
only `waitingFor` text, so none of that runs.

Claude Code keeps one registration file per live session, and the adapters already read it to find
the session's owner. It also holds the session's status and `statusUpdatedAt`, which moves only when
the status changes. Checked on Claude Code 2.1.345: a live session's file has `status`,
`waitingFor`, `statusUpdatedAt` and `startedAt`. In a session left at a question, `statusUpdatedAt`
stayed the same for 100 seconds, and while a session was busy a rewrite of the file moved only
`updatedAt`. A file without `statusUpdatedAt` gives no question, so the prompt takes the one-time
notice. Step 1 adds the fields to the daemon's schema as optional.

A pure function next to `claudeTurnQuestion` (`lib/drivers/claude-turn-question.ts`) turns that
record into the question:

```ts
claudeNativePrompt(session): WorkTurnQuestion | null   // null unless it is `waiting`
// id:   `claude-wait:${statusUpdatedAt}`
// at:   statusUpdatedAt
// wait: statusUpdatedAt
// text: 'Claude Code is waiting for you in the app: <waitingFor>.'
// actions: [], answerInApp: true
```

`describeClaudeSession` and `describeCliWork` both use it.

- **Why not the transcript.** A pending tool call looks the same whether it runs or asks, and a
  transcript can fail to load. A question that came and went with that read would retire the card of
  a prompt that is still open. The status time needs no transcript and survives a daemon restart.
- **Why `wait` is set.** It opts in to the stored stage that Codex uses: the question is saved
  before Neo is woken, a lost wake is retried, and a prompt older than the step's start still
  counts.
- **Several prompts in a row.** A new status time means a new card. If the status never leaves
  `waiting` between two prompts, the same card covers both.
- **A failed read is not an answer.** When `claude agents` says `waiting` but the registration is
  missing or says otherwise, the session is changing. `work.status` then fails with
  `{ok: false, reason: 'busy'}`, as Codex does; it does not report `running`. When the live sessions
  cannot be read at all, Desktop status says `done` today, which would retire the card. It will
  return the failure, as the CLI status does. `readDriverLive` gives null for a failure, so neither
  retires a card or counts as seen, and the next round reads again.

### A prompt during a wait

A step can already be waiting when its worker stops at a prompt: the wait was set before this
ships, or the human started a turn in that session. `neo-todo-follow` skips such a step, but the
report sweep in `refresh` already reads its worker. Today it drops the prompt. It will run the same
two steps as `neo-todo-follow`: retire a card whose question is gone, then `noteNeedsYou`, which
sends every question to `noteTurnQuestion` to be stored with its text and actions for relaying.

- `noteTurnQuestion` accepts a step that waits on a time or a condition. A step the human holds
  stays quiet.
- The card does not change the wait. While it is open the step shows as the human's; when it
  retires, the wait goes on to its own end.
- This holds for every question, with or without `wait`. One without it, such as a question that ends
  a turn, keeps its own rules for when to tell Neo and when to retire its card.
- A saved wake that was not delivered is retried from the sweep too, as it is from follow.
- So waits that exist when this ships need no data repair: the first sweep finds their prompts.

**Steps that share a worker.** `planNeoTurnReportSweep` reads each worker once and keeps only its
first step, which may be finished or held. It will still read once, but return every step of that
worker. The turn report goes to the first, as today; the prompt goes to each step that waits on a
time or a condition. A step that joins a worker makes its status unread again.

### A prompt without a question

An adapter can report `needs_you` with no question at all, for example Codex before its wait
boundary is known. A working step becomes `blocked` by `worker`, which puts it on Neo's turn list
with repeats. The existing note behind `claimNeedsYou` stays as the one notice for this case only,
as today, and now reaches waiting steps too. It is sent once per stop, leaves the wait as it is, and
is cleared when the worker moves on. When a question appears later, the card path takes over.

## 2. No timer on top of a prompt

`admitNeoTodoWait` (`lib/neo/todo-operations.ts`) is already the pure gate for `neo.todo.wait`.
It gains one fact, whether the worker is at a native prompt, and one refusal, `worker_at_prompt`.
A relay is accepted only once the daemon has stored the question, so the text depends on whether the
status just read carries one:

| Status | What the refusal tells Neo |
|---|---|
| with a question | No wait is needed. The daemon stores the question on its next pass and wakes you. Then call `neo.question.ask {kind: "relay", todoId, text, options}`, with `options: []` if it lists none; the card is the wait. |
| without one | It cannot be relayed. Call `neo.question.ask {kind: "choice", askId, todoId, text, options: ["I answered in the app"]}`, plus `retireWhen` if the step has no check. The step stays blocked by its worker, as section 1 says. |

If the live read failed and the stored status is `needs_you`, neither text applies, since that does
not say whether there is a question. The wait is refused with the existing
`worker_status_unavailable`, which tells Neo to retry. Nothing is stored or claimed and the step
stays as it is. The daemon's next round reads again, and so does Neo's retry.

- It refuses every new wait: timer, condition and probe. The worker is in the middle of the step, so
  the step waits for the human, not for a time. A prompt that comes later is covered above.
  Ending a wait (`reason: null`) is always accepted.
- The facts stage reads `work.status` now and tests it with the existing `isWaitingOnPrompt`. If
  the read fails, only a stored `needs_you` refuses the wait. A step with no worker has no prompt.
- A human who wants to leave it for later still can: they hold the card or the step.

`packages/prompts/src/neo/tools/neo.todo.wait.md` states the rule, but the gate enforces it.

## 3. A turn cut by a Claude Desktop restart

`withClaudeTurnCut` sets `turnCutAt`, and `neo.todo.continue-cut-turn` then continues the worker
at most once. Today it only sees turns the daemon itself ran, and only when the daemon restarted.

The decision becomes one pure function, `claudeTurnCut`, over the transcript's last turn, the
live sessions and the daemon's start time:

| Who ran the turn | Cut when the turn has no end, the session is not busy or waiting, and |
|---|---|
| the daemon | it started before this daemon process (unchanged) |
| Claude Desktop | no live process holds the session, or that process started after the turn's last line |

The live process's start time comes from its registration file, which the adapter already reads
for the owner. A turn the human interrupted is not cut; the transcript marks it. If the live
sessions cannot be read, the answer is "unknown" and nothing is sent, as today.

This also completes section 1. When the app restarts under a prompt, the next status read retires
the card, the step returns to `doing`, and the same read reports the cut, so the worker goes on.
A delivery made after the cut stops a second one, as today. The message changes from "a daemon
restart" to "a restart".

## 4. One copy of a worker's status

Neo stores a worker's status in `neo_todo_sessions.live_status` and again as `live` in the
`nudge` fact. Different code writes each. `decideTodoState` reads the first and `nextStepOwner`
the second, so the two can disagree about the same worker.

Keep `live_status` and delete the nudge copy.

- **Why this one.** It is the judged status (`decideCardLiveStatus`), and it also covers workers
  on paired daemons. `work_sessions` stays: it is the app's own session list, not Neo's judgement,
  and it has no rows for paired daemons.
- **One writer.** `recordWorkerStatus(todoId, ref, outcome, now)` applies `decideCardLiveStatus`
  and writes the status and a new `live_since`, which changes only when the status does. It writes
  nothing if the step has moved to another worker.
- **Every `work.status` read of a step's worker uses it**: settle, follow, and the report sweep for
  waiting steps. The sweep already reads these workers and throws the status away.
- **The nudge stops writing status.** It keeps its cheap read of `work_sessions` to decide whether
  to nudge; settle has refreshed the stored status earlier in the same round.
- **"Unknown" is not a status.** It is the existing `unchecked` flag on the last read.

## 5. Who looks after a pull request

Today three rules decide this in different places. The sweep query drops rows without an owner,
unless they wait for a cross-model review. `coding.pr_unowned` is told once per pull request. A
pull request that waits for the review bot, or is a draft, is skipped even when its owner's
session is archived.

One pure function in the coding pack replaces them:

```ts
planCodingPrCaretaker(facts):
  | { by: 'todo' }      // an open todo claims it
  | { by: 'worker' }    // its owner's session is open
  | { by: 'neo' }       // no known owner, or the owner's session is archived
```

The facts exist already: the ledger's `owner`, `work_sessions.archived` and the open todos' claims.
`readCodingUnownedClaims` mixes two facts: pull requests that an open todo names, and rows that have
an owner. Only its todo half is kept, as `readCodingTodoClaims`. Otherwise an archived owner's pull
request would count as claimed. An owner on a paired daemon counts as open; if it cannot be reached,
the sweep already escalates.

`sweepCodingPrs` then asks one question per row:

| Caretaker | What happens |
|---|---|
| todo | as today: its worker is reminded, and the step shows as stuck after its limit |
| worker | as today for the author's turn; a review or draft past its limit is adrift |
| Neo | no reminders to a missing worker; once the wait passes its limit it is adrift |

**A worker that is still in the turn that opened it is not guessed at.** Its turn is recorded only
when it ends, so until then the pull request may have no known owner. Nothing is inferred from times
or from text in a transcript, and `codingPrMayBeInRunningTurn` goes away. If the pull request passes
its limit, Neo gets a reminder and adds it to that worker's step, which is a claim. A missed owner
costs one reminder, not a card.

An adrift pull request gets one new ledger column, `adrift_since`: when a sweep first found it so.
For one without a caretaker, only someone taking it clears that time; a new head or state does not,
so a pull request that keeps changing still reaches the human. For one with an open worker, the end
of that review or draft wait clears it.

`adrift_since` names one episode, and is part of the event's subject:
`<repo>#<number>@<adrift_since>`. So a reminder from an earlier episode never counts.
What happened to each reminder is already stored. Its receipt names the round message that carried
it, and the mailbox and that message's row say the rest. So each one is in one of three states:

| State | When |
|---|---|
| got | the round message is `consumed`; its `timestamp` is when Neo took it |
| waiting | its row, its round's mailbox entry or the round message is still queued for Neo's session |
| lost | anything else: the message failed, was cancelled, or was queued for a session Neo has left |

One pure function, `planCodingReminder`, decides from those:

| Reminders in this episode | What is due |
|---|---|
| none | the first reminder, now |
| one is waiting | nothing |
| Neo got 1 | the second, 2 hours after Neo got it |
| Neo got 2 | the third, 4 hours after Neo got the second |
| Neo got 3 | the human's card, 18 hours after Neo got the third |

- **Only delivery counts.** A round is written while Neo is busy and delivered when the turn ends, so
  neither a queued reminder nor the round itself moves the clock. There is never a second reminder
  while one waits. The card comes at least 24 hours after Neo got the first reminder of this episode.
- **A lost reminder does not count, and the next sweep sends it again.** The event's existing
  `identityText` is the number of reminders in this episode that Neo got or that were lost. It stays
  the same while one waits, so a repeated sweep or a restart adds nothing. It changes when one is
  lost, so the retry is a new event and is not dropped as a duplicate.
- **Status and time are one write.** `updateMessageStatus` sets `consumed` and `timestamp` in one
  transaction today, on every path. Step 8 pins that with a test.
- Neo is told with one kind, `coding.pr_adrift`: give it to a worker, add it to the step of the
  worker that has it, or close it. It has no ask, so no helper takes it and no card covers it. It is
  told at level 2, since the count that level 3 prints is not kept for it; its text gives the number.
- While the card is open nothing more is sent; the card is the reminder.
- The card comes from the daemon, not from Neo, through the existing `openDaemonCard` and the pack's
  `systemCards`. It belongs to Neo's session, as the card for an unanswered message does, so it needs
  no matter. If Neo already has an open card about the pull request, no second one opens.
- The card's id is derived from the pull request and `adrift_since`, and its `params` hold the full
  head it asks about. The sweep finds the card and its answer by that id, so a restart loses nothing
  and no second copy of the answer is stored.
- It offers "Let Neo find a worker", "Close it" and "Leave it". Neo gets the answer and acts on it.
  "Leave it" is quiet while the ledger's head is the card's head; a new head sets `adrift_since` to
  the time the sweep sees it. After any other answer, or a discarded card, `adrift_since` becomes
  that time. So a pull request that still has nobody is told again and asked again a day later.
- When someone takes the pull request, or it is merged or closed, the sweep retires the card.
- Pull requests by bots, in repositories that are not watched, or whose ledger row is stale are
  left out, as today. A pull request that waits for the human keeps its single reminder.
- `wakeCodingUnownedPrs`, its query, `coding.pr_unowned` and `pack_coding_pr_unowned_state` are
  deleted. Old pull requests are then covered too, not only those opened after a start date.

## 6. Issues a worker filed and nobody took

Nothing reads open issues that have no todo. Telling Neo about all of them would flood it, since
this repository has about 290 open. The rule is narrow. An issue is listed when all of these hold:

1. **An agent filed it.** Its body has an `Agent:` line or the Claude Code attribution. The GitHub
   author cannot tell, because agents file under the human's account. Worker rules will ask for
   the `Agent:` line on issues, as they do on pull requests.
2. **It is new.** It was opened after this feature started, and at least 4 hours ago, so the worker
   that filed it has time to take it. Older issues are never listed.
3. **Nobody has it.** No open todo names it, no open pull request closes it, and it has no
   assignee. A sub-issue counts as taken when its epic is; if not, only the epic is listed.
4. **It is not set aside.** It has no `later` label.

A pure function, `planCodingUnclaimedIssues`, applies the four rules. A new pipeline,
`coding.unclaimed-issues`, reads each watched repository every 4 hours, decides, and uses the same
`planCodingReminder` with fewer reminders. An issue's episode starts when it is
first listed, and its event's subject names the episode in the same way:

| Reminders in this episode | What is due |
|---|---|
| none | the first reminder: add a todo, close it or label it `later` |
| one is waiting | nothing |
| Neo got 1 | the second, 8 hours after Neo got it |
| Neo got 2 | it goes on a card for the human, 16 hours after Neo got the second |

- Each issue is its own event, `coding.issue_unclaimed`, never one long list, which would be cut at
  the message limit. Neo's round already shows only what fits in 4 KB, says how many more wait, and
  keeps the rest for the next round, so a burst arrives in pages. An issue still waiting for its page
  has no second reminder and no card yet.
- The human gets one card per repository, not one per issue. It lists the oldest ten in its document
  and says how many more wait. It offers "Let Neo take them" and "Set them aside"; a written reply
  can name single issues. Neo gets the answer, and adds todos or sets the `later` label.
- While a card is open, no second one opens for that repository. The card retires when none of its
  issues is left. After an answer, the issues on it that still have nobody start a new episode at the
  answer time, so the others go on the next card and none is missed.

The only new storage is one row per repository: the start time, the last read, and when each
issue's episode started. An issue that is taken leaves the list.

## What is deleted

- `live` and `liveSince` in the nudge fact, and `noteWorkerStatus`
- the one-time event for an unowned pull request, its query, its table and its running-turn guess

## Change plan

Each step is one PR from `dev` and works alone. Steps 1 to 4 fix the reported stop and go first.
2 follows 1. 5 to 7 are one chain and 8 to 11 another; 12 to 14 follow 8.

1. **Wire: Claude prompts as questions.** `claudeNativePrompt` and the status time, used by both
   Claude adapters. Estimate: 4 files, 90 lines, 180 test lines.
2. **Wire: a prompt during a wait.** The report sweep covers every waiting step of a worker,
   with a card or the one notice. Estimate: 3 files, 90 lines, 190 test lines.
3. **Wire: the wait gate.** The status fact, the refusal and the tool text.
   Estimate: 4 files, 50 lines, 100 test lines.
4. **Wire: turns cut by a Desktop restart.** `claudeTurnCut`, the process start time and the
   message. Estimate: 3 files, 80 lines, 180 test lines.
5. **Build: `recordWorkerStatus`.** The `live_since` column and the writer.
   Estimate: 4 files, 70 lines, 120 test lines.
6. **Wire: one status.** Settle, follow and the report sweep write through it; owner and queue
   facts read it. Estimate: 3 files, 90 lines, 180 test lines.
7. **Delete: the nudge copy.** Estimate: 4 files, 60 lines, 60 test lines.
8. **Build: the pull request reminder.** `planCodingPrCaretaker`, `planCodingReminder` with its read
   of the three states, and the `adrift_since` column. Tests drive the real queue through a busy
   turn, a failed round, a cancelled one, a new Neo session and a restart at each point.
   Estimate: 6 files, 170 lines, 360 test lines.
9. **Wire: the sweep.** One caretaker per row and `coding.pr_adrift`; the old event stops.
   Estimate: 4 files, 100 lines, 200 test lines.
10. **Wire: the pull request card.** Opening, answer and retirement, in the human's language.
    Estimate: 7 files, 150 lines, 180 test lines.
11. **Delete: the unowned path.** Estimate: 6 files, 120 lines, 80 test lines.
12. **Build: `planCodingUnclaimedIssues`.** The rules, the issue read and its storage.
    Estimate: 4 files, 180 lines, 240 test lines.
13. **Wire: the reminders to Neo.** The pipeline, its kind and the worker rule.
    Estimate: 4 files, 80 lines, 130 test lines.
14. **Wire: the issue card.** Estimate: 6 files, 130 lines, 160 test lines.

## Acceptance

| Case | Expected |
|---|---|
| a Claude worker asks for permission | Neo relays one card that opens the app; the step waits on it |
| the human allows it in the app | the card retires and the step is `doing`, with no message to the worker |
| a tool is running and nothing asks | no question |
| a second prompt follows the first | a card is open as long as something is asked |
| the transcript cannot be read while a prompt is open | the card stays |
| the registration cannot be read while a prompt is open | the card stays; the next round reads again |
| the daemon restarts while a prompt is open | the same card stays; no second one |
| Neo sets a timer, condition or probe while the worker is at a prompt | refused with `worker_at_prompt` |
| the same, but the live read fails and the stored status is `needs_you`, also when the one-time notice was already sent | refused with `worker_status_unavailable`; nothing stored or claimed; once a read succeeds, Neo's retry gets the text for that status |
| Neo ends a wait while the worker is at a prompt | accepted |
| a step already waits and its worker is at a prompt | Neo relays one card; the wait is unchanged |
| two waiting steps share that worker, and a finished or held step comes first | both waiting steps are told; the other is not |
| a worker ends its turn with a question, while its step works or waits | it is stored with its text and actions; Neo can relay it as a card |
| a waiting step's worker is at a prompt the adapter cannot name | one notice; the wait is unchanged |
| the prompt goes away during that wait | the card retires and the wait goes on |
| a step the human holds has a worker at a prompt | nothing is sent |
| Claude Desktop restarts while a prompt is open | the card retires and the worker is told to go on, once |
| Claude Desktop restarts in the middle of a tool call | the worker is told to go on, once |
| the human interrupts the turn | nothing is sent |
| the step is held, done or waits for a merge when the app restarts | nothing is sent |
| a step waits for a merge and its worker goes idle | the wait stays; the stored status says `done` |
| a pull request has no owner and has a conflict past its limit | Neo is told at once, after 2 hours and after 6 |
| nobody has it after 24 hours | the human gets one card, and Neo is not told again |
| it was past its limit for weeks before this ships | same, counted from the first reminder |
| its owner's session is archived while it waits for review, and no open todo names it | same |
| its state or head changes every few hours and nobody has it | the card still comes after 24 hours |
| a worker takes it while the card is open | the card retires |
| the human answers "Let Neo find a worker" and a day later nobody has it | a new card |
| the human answers "Leave it", and the daemon restarts | still quiet |
| a new head is pushed after that | Neo is told again, and the card comes a day later |
| an open todo claims it | Neo is not told twice; the step shows as stuck |
| the worker that opened it is still in the same turn, and its limit passes | Neo is told and adds it to that worker's step; no card |
| an unrelated worker runs for days, or lists the pull request | it changes nothing |
| a worker files an issue and takes it the same day | never listed |
| nobody takes it | Neo is told 4 and 12 hours after it was opened; the human's card comes a day after the first |
| fifty issues become due at one read | Neo gets them over several rounds, and none is dropped |
| the fiftieth issue reaches Neo a day after the first | its second reminder and its card count from then |
| a pull request is adrift again after it was taken or after an answer | the old reminders do not count; Neo gets a new first one, and the card comes a day after it |
| Neo is in one turn from before the first reminder until after the whole schedule | one reminder waits; no second one and no card; the clock starts when Neo gets it |
| a round that carries a reminder fails, twice | the next sweep sends it again each time; only the one Neo gets counts |
| Neo moves to a new session while a reminder waits for the old one | it is sent again to the new session |
| the daemon restarts while a reminder is held, in a round, or just taken | one reminder, and the same clock |
| twelve issues reach 24 hours in one repository | one card with ten; the other two are on the next |
| an epic has a todo and five open sub-issues do not | none is listed |
| the feature starts in a repository with hundreds of open issues | none of them is listed |

## Not in this design

Answering a Claude prompt from the card, turning every timer into a condition, and sorting the
issues that were open before this starts.
