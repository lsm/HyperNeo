# Neo attention: one entry for everything the daemon tells Neo

Status: the entry and the owner table below are built. Of the kinds, `todo.neo_step` was never
built as its own kind: the turn list (`neo.turn_list`, `attention/sweep.ts`) stands in for
it, and the coding kinds now built differ from the table (see `packs/coding/attention.ts`).
The 2026-12 revision (next section) replaces per-event delivery with one message per round.
Where the two disagree, the revision wins.

Not described below: when chores pile up or a stuck item is raised a second time, the round hands
them to a clone of Neo (`attention/clone.ts`) instead. [A helper for Neo](neo-helper.md) covers that clone and the
proposed change to it.

## Revision: one pipeline, one message per round

### Why

The entry decides well but still delivers each event on its own, and many producers never
reach it. Neo hears from the daemon at several rhythms, each with its own "already told"
record:

- a wake per event, or a digest item held for the 15-minute flush
  (`NeoWakeQueueRepository.flushDue`);
- the turn list's own 30-minute beat and `neo_turn_told` counts (`attention/sweep.ts`,
  `attention/turn-beat.ts`), and the same list shown again as prompt context
  (`plan-context-pipeline.ts`);
- producers that write to Neo's session without the entry: the runner's `tell`
  (`service.ts` → `deliverForward`, used for human-turn reports and worker release
  notes), worker reports and questions (`service.ts`, `worker-question:` keys), session
  question notices (`tellSessionQuestion`), preference changes (`preferenceChanged`),
  stall reminders (`neo-stall-reminder-write.ts`, three per todo), retired-question notes
  (`neo-ask-todo-repository.ts`), external events (`mailSessionEvent` in `app.ts`) and
  scheduled wakes (`session-schedule-delivery.ts`).

The same fact can reach Neo through two doors, and a fix to one clock can leave another
path silent: the turn list once went unsent for a day because the prompt hook reset the
beat's timer.

### Two ways in

1. **Direct: the human.** Chat messages, card answers (`operations.ts` answer notes), and
   the human working inside a worker session. These go straight to Neo, unfiltered and
   unbatched, as today.
2. **The round: everything else.** One superpipe, `neo.attention.round`, is the only
   writer of daemon messages to Neo's session.

Inside the round there are two inputs, and they are the same thing seen from two sides:
what has piled up, and what has not moved. Both are read when the round runs.

- **Held events (push).** A producer calls `neo.attention.tell(event)`. It decides as
  today (read, decide, render) but no longer delivers: it stores the event, its level and
  its rendered text as one row in the existing `neo_notes` lane, keyed by the event's
  durable id, as `hold` keys rows by `messageUuid` today. Distinct events never merge: two
  worker questions on one todo are two rows and two lines. Only a kind that declares its
  event a replaceable state (`latestOnly` in `decide.ts`, today `turn.report`) replaces
  its older pending row for the same subject. The render groups rows by subject.
- **Scanned state (pull).** The round reads what is stuck from current state: steps whose
  next move is Neo's (the owner table below), stalled workers, idle asks, idle open PRs
  (`coding.idle_with_open_pr`), held model lines. Nothing has to remember to report these;
  if the state is still true, the round finds it.

### Levels

The kind's decision now returns a level instead of `wake` or `digest`. `drop` stays.

| Level | Sends | Kinds |
|---|---|---|
| P1 decide now | starts a round at once | worker question, blocked or failed report; `turn.report` failed or needs_you; `worker.session_error`; `request.reply_failed`; `work.disk` at its floor; `coding.merge_held`, `coding.merge_failing`; `coding.github_budget` (hold GitHub-heavy work until the reset); scheduled wakes Neo set for itself |
| P2 progress | when Neo's turn settles | worker done reports, other `turn.report`; PR events (`coding.merge_confirmed`, external events, new PRs, `coding.pr_unowned`); `coding.review_after_approval` (add the review todo); finished-todo worker release; `todo.wait_ended`; `voice.key.saved` (it asks Neo to run the voice tests) |
| P3 stuck, nobody moved | when Neo's turn settles, then again while unchanged | Neo-owned steps (the former turn list, `neo.turn_list`), `todo.stalled`, `todo.blocked`, `todo.unworked` not approved, `ask.idle`, `coding.idle_with_open_pr`, `model-routing.line_held`, `driver.health`, `coding.github_health`, `coding.pr_sweep` (the PR sweep's escalation: after its own owner reminders when the author must act, at the wait's own limit for CI, cross-model and human review) |
| P4 for the record | only inside a message another level sends | `todo.line_moved`, `work.cleanup`, preference changes, retired questions, `work.disk` at its warn line (above the floor) |

### When a round runs

Three triggers, all coalesced into one pending run:

- **P1 held**: `tell` holding a P1 row requests a round.
- **Turn settled**: Neo's main session reports `idle` (`session.updated` on the internal
  bus). This is how P2 and P3 reach a busy Neo: every turn end is a chance, so back-to-back
  turns cannot skip them. A round started this way sends even if Neo has already begun
  another turn; the entry queues behind it and becomes Neo's next turn.
- **Sweep**: the 5-minute sweep, which finds new P3 state and is the fallback if a
  settle signal is lost.

Only one round runs at a time. The pending run is a set of flags, `p1` and `settled`, plus
the sweep. `p1` only wakes a round early; it never decides what sends. Urgency comes from
the rows the round reads: an eligible P1 row (held, pending, not covered) sends whatever
started the round. A trigger that arrives while a round runs (a P1 included) adds its flag to the
pending run; flags only accumulate, so a sweep arriving after a turn settled keeps
`settled`. The rerun starts when the current round commits or aborts, reads everything
held by then, and is judged on all its flags. A round that has nothing to send sends
nothing.

What may send, by trigger and Neo's state when the round reads it:

| Round has | Sends |
|---|---|
| an eligible P1 row, any trigger, any state | every eligible line |
| no eligible P1; `settled`, any state | every eligible line, if a P2 or a due P3 is present |
| no eligible P1; Neo idle | every eligible line, if a P2 or a due P3 is present |
| no eligible P1; Neo busy, no `settled` | every eligible line, only if a P2 row has been held, or a P3 item has been due, for more than 30 minutes |

So a P1 held just before a crash, whose round was never requested, sends on the next
sweep even while Neo is busy; and a `p1` flag whose row a card now covers sends nothing
on its own.

Anything else stays pending for the next round.

A level says how fast a held event sends; a kind's ladder still says when the same
condition counts as told again. So a P1 kind with a ladder, today only
`coding.merge_failing` (4 h), sends at once and again at its rung if its producer reports
it unchanged. Every kind registered in `decide.ts` and the packs has a level in the table
above, except `todo.done`, which stays dropped (a finished todo is told with its ask).

### One round

`neo.attention.round(now, trigger)`:

1. **Read**: pending held rows from `neo_notes` with their versions (job id and payload
   hash); scanned state; open cards covering each subject; and the told record.
2. **Plan**, pure, `planNeoRound(rows, scanned, told, trigger, now)`:
   - every held row is its own line; lines for one subject sit together under it;
   - coverage is per line, with the rule `decideNeoAttention` applies today
     (`decide.ts`): a line whose subject an open card covers is dropped, except a
     `turn.report` with `cardWaitProgress`, which still sends. The predicate moves out of
     `decide.ts` so `tell` and the plan share it. A dropped held row is consumed, not sent;
   - a P3 item whose subject also has a P1 line in the same message is left out; it is
     not counted as told, so its episode keeps its count and stays due. A held P3 row left
     out this way stays pending, not consumed;
   - a held P3 row (a producer's one-shot escalation, such as `coding.pr_sweep`, which marks
     its own reminders spent once the hold succeeds) is due when held: it can start a round
     by itself with no scanned state, and for the busy rule its age counts from when it was
     held. It is told once and consumed with the message;
   - whether to send follows the trigger table above;
   - a P3 item is due when its condition is new, or when it passes the next rung of its
     kind's ladder (`ladder` in `decide.ts`, counted from its `since`). Ladders stay as
     built: `todo.blocked` 4 h and 24 h; `todo.stalled` and `coding.idle_with_open_pr`
     4 h; `todo.unworked`, `ask.idle`, `driver.health` and `coding.github_health` 24 h;
     each stops after its last rung. Kinds with no ladder, such as
     `model-routing.line_held`, are told once. Only Neo-owned steps (the turn list) keep
     repeating, every 30 minutes, as today;
   - P4 rows never start a message; they ride along and are consumed with it.
3. **Render**, pure: one message, sections in level order, one line per held row or P3
   item, with absolute times and, for P3, how many times Neo has been told about this
   condition and since when.
4. **Commit**, one named write op, `neo.attention.commitRound`, in one transaction:
   - if the round's uuid already has a submission receipt, return it and change nothing
     (a replay after a crash after commit does not count twice);
   - check every consumed held row is still pending at the version read. If one was
     replaced or consumed since the plan, abort the whole commit and rerun the round;
   - enqueue the mailbox entry and record its receipt (what `submitSessionEvent` does);
   - mark exactly those rows completed with the round's uuid and update their
     `neo-note:` receipts, as `attach` does today;
   - bump the told record for each P3 item in the message.

   The uuid is a hash of the sorted held row ids and versions plus the sorted P3 (kind,
   subject, `since`, times told before this round). A retry of the same plan gets the same
   uuid; the next real round has new rows or counts and a new uuid.

   Each held row also carries the dedupe key its producer uses today, unchanged (for
   external events, `session-event-delivery.ts` hashes origin, target session and the
   original message uuid). `tell` refuses a row whose key already has a receipt, and
   `commitRound` writes that receipt for every row it consumes. Old deliveries and new
   rounds share one lookup, so a retry from before or after the upgrade is refused the
   same way, and nothing needs migrating.
5. **Escalate**, pure, from the told record: a P3 condition told twice and unchanged for a
   day opens the one human card (`turn-beat.ts`). It is a system card
   (`overdue-card.ts`) that names the step, what it is stuck on and one button.

The told record is `neo_turn_told` widened from steps to any P3 condition: kind, subject
type, subject id, `since`, times, told at. One row is one episode of one stuck condition:
when its `since` changes the condition is new and the count starts at zero. Only P3 tells
of that episode count; a P1 or P2 line about the same todo does not move it toward the
card.

The prompt hook keeps the plan and memory context but no longer shows the turn list or
counts as telling.

### What goes away

The per-event wake in `neo.attention.tell`, the 15-minute flush timer, the turn list's own
beat, the stall reminder writer and its three-reminder count, and each bypassing
producer's own delivery and "told" record. The turn list, which stands in for
`todo.neo_step`, becomes the round's P3 scan; there are no step ladders to convert.

### Change plan

Each slice is one PR from `dev`, failing tests first. Each Wire moves one call site, and
at every point each held row and each stuck condition has exactly one consumer: rows that
carry a level are read only by the round; rows without one (written before the upgrade)
are read only by the old flush and `attach`. Old timers and readers go only after the
round owns their path.

1. **Build:** `planNeoRound` and the render, pure, with tests for each rule above;
   `neo.attention.commitRound` with tests for replay, a row replaced between plan and
   commit, and a row consumed by another reader; the widened told record (migration adds
   kind, subject type and told at, keeping existing rows as step episodes).
2. **Wire:** `neo.attention.round` on the sweep and the turn-settled trigger, owning
   Neo-owned steps only. The turn list beat stops sending in the same PR (one consumer);
   its code stays.
3. **Wire:** the prompt hook stops showing the turn list.
4. **Wire:** `tell` holds level rows instead of delivering and requests a round on P1; the
   flush and `attach` skip level rows.
5. **Wire:** the round scans `todo.stalled`; the stall reminder writer stops sending.
6. **Wire, one PR each:** move onto `tell` the runner's `tell`, worker reports and
   questions, session question notices, external events for Neo's session, scheduled
   wakes, and preference changes (`preferenceChanged` in `service.ts`). Each passes the id
   it delivers under today as the event id and its receipt key as the row's dedupe key, so
   its own delivery goes but its receipts stay the record. Retired-question notes are the
   exception: retiring a question and enqueueing its note are one repository write today
   (`retireCheckedQuestion` in `neo-ask-todo-repository.ts`), so that write holds the P4
   row in the same transaction instead of calling `tell` afterwards, under the same id
   `neo-question-retired:<question id>`. A crash leaves both or neither. A note enqueued
   before the upgrade stays in the mailbox and is delivered as today; the question is
   already retired, so it cannot be held again. After the last of these PRs, the round is
   the only daemon writer to Neo's session.
7. **Delete:** the round adopts any level-less rows still pending as P2 (same ids,
   receipts updated as `attach` does); then remove the 15-minute flush, the turn list beat
   and the stall reminder writer. Receipt lookups stay: they are the dedupe path.

Acceptance:

| Case | Expected |
|---|---|
| A prerequisite or wait fails while Neo is busy, seen only by the scan | Neo's next message after its turn names it, at P3 |
| A worker reports a failure | a round starts at once; its todo is one P1 line, not also a P3 line; that P3 episode's count does not move |
| A card covers a todo; its worker sends a `cardWaitProgress` report and another todo fails | both lines send; other held rows for the covered todo are dropped |
| A turn settles while a round runs, then a sweep arrives | the rerun keeps `settled` and sends P2 and due P3 |
| Neo is busy; a P2 row has been held 10 minutes and a sweep runs | nothing sends; at 30 minutes the sweep sends it |
| The daemon stops after holding a P1 question, before requesting its round; Neo is busy | the next sweep sends it |
| The PR sweep holds its escalation; nothing is scanned for that PR; Neo is idle | the next round sends it at P3; it is told once |
| The same PR escalation is held beside a P1 line for that PR | the P1 sends; the escalation row stays pending for the next round |
| The daemon crashes during a question retirement | either the question is still open and no row is held, or it is retired and its row is held; the note sends once |
| A retired-question note was enqueued before the upgrade | delivered once from the mailbox; no held row is created for it |
| A round starts on `p1`, but a card now covers that P1 and only P4 rows remain | nothing sends; the P1 row is consumed as covered |
| An external event was delivered before the upgrade and is retried after step 7 | refused by its existing receipt; not sent again |
| Two worker questions on one todo before the round | both questions in one message, under that todo |
| Five events and two stuck steps within one round | one message to Neo, ordered by level |
| Neo runs turns back to back for an hour | P2 and due P3 items arrive at the first turn end, not after the hour |
| A P1 event is held while a round is committing | one rerun right after; the P1 is not lost or sent twice |
| A newer report replaces a held row between plan and commit | the commit aborts; the rerun sends the newer one only |
| The daemon crashes after commit, before the round returns | the replay is refused as seen; counts do not move twice |
| Upgrade with digest notes still pending | each is delivered once, by the old flush before step 7 or the round after it |
| A stuck step stays unchanged | told again every 30 minutes (other stuck kinds at their own interval); the human card opens only after two P3 tells and a day |
| Neo acts on the step | no further repeats; no card |
| The prompt hook runs many times | no repeat is delayed |
| The human sends a message or answers a card | delivered directly, never batched |

## Original design (2026-11): summary

About 20 producers write prose straight into Neo's session. Each decides alone whether to wake Neo, whether to repeat, and how to remember it already told Neo, using seven receipt stores and one in-memory set. Nothing re-checks whether an older message is still true.

That fails both ways. Many notices are ones Neo almost never acts on: todo-done notes, notes about todos already waiting on a human card, repeated stalled-ask reminders, "waiting for a worker" notes. Meanwhile facts the daemon holds never reach Neo:
- a PR merged or closed outside a todo is told only to its owner (`deliverCodingPrEvents`, `pr-events.ts`);
- a todo with an idle worker and an open PR gets no reminder, because the coding `waiting` hook exits the nudge pipeline (hook at `todo-prs.ts:533`, exit in `todo-runner.ts`);
- work done by a session the ask does not track has no event;
- turn reports for old turns arrive as new, with nothing checking for a newer report from the same worker;
- a failed todo is told once, and the cancelled-prerequisite note is de-duplicated only in memory;
- a todo whose result is more work (a design, research, a plan) can finish and its ask settle with no follow-up todo.

Wake and hold already exist (`prepareEntry` in `lib/mailbox/registration.ts`; the 15-minute hold flush). What is missing is one place that decides whether a message is worth telling, and anything that brings an unhandled one back.

This design adds one core entry, `lib/neo/attention/`: one superpipe, `neo.attention.tell`, and one pure decision. Every automatic message the daemon sends Neo goes through it; no producer writes to Neo's session directly. Messages from the human, card answers and a worker's deliberate message do not go through it and are never filtered. It adds no table. Packs add kinds through one `NeoPack.attention` hook.

## The entry

A producer calls `neo.attention.tell(event)` where it calls `tell` or `wakeNeo` today:

```ts
type NeoAttentionEvent = {
  kind: string;                        // 'todo.neo_step', 'coding.merge_held', ...
  subject: { type: string; id: string };
  since: number;                       // when this state of the subject began
  facts: Record<string, unknown>;
};
```

The superpipe:
1. **Read** the facts every kind may consult: the open cards covering the subject (`neoTodoCovered`), whether the human must act (`neoTodoAwaitsHuman`), and the latest turn report from the same worker.
2. **Decide**, pure: `decideNeoAttention(event, known, now)` returns `wake`, `digest` or `drop` with a reason, from the kind's row below. Cross-kind rules come first, and apply only to the kinds in the table that are not `pass`: a subject covered by an open card is dropped; a turn report superseded by a newer report from the same worker is dropped.
3. **Render**, pure, from the event's facts only, with absolute times. The same event always renders the same text.
4. **Deliver.** The message uuid is `<kind>:<subject>:<since>:<step>:<text hash>`, where `step` is how many repeats are due (below) and the hash is of the rendered text. Both delivery primitives refuse a seen uuid but throw when a seen uuid arrives with different content (`PromptContentConflictError` in `NeoWakeQueueRepository.hold`, `idempotency_conflict` in the job queue), so the text is part of the key: the same step with the same text is refused as seen, and a real change in what Neo would be told is a new message. The render therefore uses only facts that matter to Neo (no live counters, no relative times), so a flapping detail cannot resend. A wake goes through the mailbox once primitive the external events use (`submitSessionEvent`), and a digest item through the existing timed hold (`NeoWakeQueueRepository.hold`) and its 15-minute grouped flush. Both refuse a uuid they have seen, so the same step is never sent twice. A drop is logged with its reason.

**Repeating without a table.** A kind that repeats has a ladder, for example 1 h, 4 h, 24 h. `step` is the number of ladder rungs that `now - since` has passed. A kind that keeps repeating after its last rung (`todo.neo_step`: every 24 h) adds one step per further 24 h, so `step` at 24 h, 48 h and 72 h is 3, 4 and 5; other kinds stop at their last rung. The 5-minute sweep re-raises every such subject from current state, so a new rung is a new uuid and is sent; an unchanged rung is refused as seen. `since` is the subject's own change time (a todo's `updatedAt`, a PR ledger row's `state_since`), so anything Neo does to the subject restarts the ladder, and a subject that is no longer true is simply not raised again. One-shot kinds have no ladder and are sent once.

## Decisions per kind

"Pass" means it keeps its current path and never enters `decideNeoAttention`. The entry must never filter the human, cards or a worker's deliberate message.

| Kind | Decision | Facts read | Repeat | Dies when |
|---|---|---|---|---|
| Human input, card answer, relayed answer, front hand-off, schedule, external event, preference changed, question retired, restart cut | pass | — | — | — |
| Worker message (`hyperneo send`, peer) | pass | — | — | — |
| `listening` on/off | record only, never wakes | — | — | — |
| `turn.report` done/running, with todo | digest. Wake if it carries a question, a `Blocked (…)` line, or the todo is `blocked`. | latest report from the same worker; todo state; covering card | none | a newer report from the same worker (fold); todo closed |
| `turn.report` notice (no todo) | digest, latest per worker | same | none | a newer report |
| `turn.report` failed / needs_you | wake | todo, cards | via `todo.neo_step` / `todo.stalled` | todo leaves state |
| `turn.report` focused status | drop ("status only, focused") | ask.focusedSession | — | — |
| `todo.done` | drop as its own item | — | — | — |
| `todo.blocked` waiting on a human card | drop ("covered by card") | `neoTodoAwaitsHuman`, covering card | — | — |
| `todo.blocked` other (needs-human without card, environment, check) | digest once per blocker revision | todo blocker, cards | 4 h, 24 h, then stop | blocker changes or clears |
| `todo.blocked` by `failure` | reason `failed` of `todo.neo_step`, not its own item | — | — | — |
| `todo.unworked`, waiting for a worker or capacity | drop ("daemon starts it") | queue reasons (`planWorkQueue`) | — | starts |
| `todo.unworked`, not approved / no instruction | digest | todo, approval | 24 h | approved, started or removed |
| `todo.neo_step` (new, core): the one Neo-facing incident per todo whose next step is Neo's (table below) | wake | the facts in the table below, read outside the pure function | 1 h, 4 h, 24 h, then every 24 h while the owner is Neo | the owner is no longer Neo |
| `todo.stalled` (unreachable, rescued) | wake | nudge incident, live status | 4 h | progress or state change |
| `todo.prereq_cancelled` | a reason of `todo.neo_step`, not its own item | — | — | — |
| `ask.idle` (open ask, nothing running) | digest only if no todo remains; a todo that needs Neo is already a `todo.neo_step` | ask, todos, cards | 24 h (today 4 h) | a todo starts or the ask settles |
| `card.check_overdue` on a todo already waiting on another human card | drop | covering cards | — | — |
| Session error on a todo worker | wake | worker, todo | via `todo.stalled` | worker running |
| Driver health stalled (core); GitHub health stalled (`coding.github_health`) | digest | health incident | 24 h | recovered |
| `coding.merge_held` (sign-off) | wake once per PR head | fresh merge facts, handoff coverage | none | merged/closed, head changes, hold resolves |
| `coding.merge_failing` | wake after 3 failed attempts on one head, as today (`CODING_DAEMON_MERGE_MAX_ATTEMPTS`) | `pack_coding_daemon_merge_failures` | 4 h | merged or head changes |
| `coding.pr_event` (later; from Neo's PR topic subscriptions): a merge or close outside a todo | digest, to the candidate asks | the event; asks with a todo PR in that repo; owner's *active* todo | none | retires as soon as it is told |
| `coding.idle_with_open_pr` (new) | digest | todo live status, PR ledger state and `state_since` | 4 h | worker running, PR state changes, merged |
| `neo.turn_list` | one wake listing waiting steps, finished asks that need settlement, and finished todos that need follow-up | recorded step owners, finished asks, and follow-up gaps | 30 min; one human card after a day | the step moves, the ask settles or gets a new todo, or a dependent follow-up is added |
| `coding.pr_unowned`, `coding.pr_sweep` escalation | wake | ledger | existing | owner assigned / PR closed |

Linking a PR outside a todo to an ask (for `coding.pr_event`) uses, in order:
1. A todo PR link. This exists today.
2. A repo where exactly one open ask has todo PRs.
3. The owner session's *currently active* todo.
4. Otherwise, one line with no ask, listing the candidate asks.

The owner-history link alone can put a merge on the wrong ask (the owner's last tracked todo may be elsewhere), so the repo rule comes first.

## Every open todo has one owner of its next step

The sweep computes a pure `nextStepOwner(facts)` for each approved, unfinished todo. The facts are read outside it: the todo, its target and worker ref, the worker's live status, the work queue's decision (`capacity.ts`), a scheduled retry, the pack's `waiting` answer, open cards covering the todo, and its prerequisites. The first matching row wins:

| Facts | Owner |
|---|---|
| an open card covers the todo | human |
| Neo put the todo on hold (`neo.todo.hold`) | nobody until Neo continues it |
| the todo is failed, or a prerequisite is failed or removed | neo |
| a prerequisite is still unfinished | that prerequisite's owner (no item for this todo) |
| blocked on `question` or `needs-human` with no open card: an answer still being delivered | daemon (the delivery resumes it) |
| blocked on `question` or `needs-human` with no open card, otherwise (even with a start target) | neo |
| live status unknown | daemon (reconcile first, no wake) |
| worker running | worker |
| a pack says it is waiting (for example an open PR) | pack (its own kind, such as `coding.idle_with_open_pr`) |
| a start target exists and the queue holds it (`planWorkQueue`: total or per-project limit reached, assigned worker busy, in priority order; or a scheduled retry) | daemon |
| a start target exists and the queue would start it now | daemon |
| no start target, or a worker idle with nothing to wait on | neo |

When the owner is `neo`, the sweep raises one `todo.neo_step` event with the reason (failed, prerequisite failed or removed, no worker, idle worker). It is the only Neo-facing message for that todo. It wakes Neo at 1 h, 4 h, 24 h, then every 24 h while the owner is Neo. Neo stops it by acting on the todo, by asking the human, or by holding it (`neo.todo.hold`). That is how approved work moves while the human is away. The wake names the todo, why the step is Neo's, and the one action that unblocks it, for example: "Its prerequisite is done and it has no instruction or worker: write the instruction and start it, or remove it." The prompt gets no new limits: Neo starts and assigns approved work on its own; starting new asks belongs to the goals system.

Tests give the owner for each row, including a todo waiting on an unfinished prerequisite (no message), a target with a queue hold (daemon), an idle worker with an open PR (pack), unknown live status (daemon), a held todo (nobody), and a failed todo with an idle worker (one `neo` message); and an unchanged Neo-owned todo still wakes after the last ladder step.

## Where it sits: core, with a pack hook

`lib/neo/attention/` is core. It knows asks, todos, questions and workers only, as `AGENTS.md` requires; a card is a question (`neo_questions`). Packs add kinds through one optional hook in `pack-contract.ts`:

```ts
attention?: {
  kinds: readonly NeoAttentionKind[];      // decide and render, registered by id prefix '<pack>.'
  scan?(now: number): Promise<readonly NeoAttentionEvent[]>;   // repeated kinds, raised each sweep
};
```

Core never branches on a pack id; it dispatches by `kind`. Coding moves its Neo-facing wakes (merge held/failing, unowned, sweep escalation) behind it and adds `idle_with_open_pr` in `scan`. Its `waiting` hook stays for worker reminders, but no longer silences Neo.

## Change plan

Slices in the `AGENTS.md` rungs, each about 100–250 production lines, branched from `dev`.

1. **Build: the entry.** `attention/decide.ts` (pure `decideNeoAttention`, the kind table, the ladder), `attention/owner.ts` (pure `nextStepOwner`), the render, the `NeoPack.attention` type, and the `neo.attention.tell` superpipe. Tests: the owner rows, covered-by-card drops, superseded reports drop, a rung is sent once and the next rung is sent, a change of `since` restarts the ladder, an unchanged `todo.neo_step` with the same `since` is sent once each at 24 h, 48 h and 72 h and never twice within one day, the same event renders the same text.
2. **Wire: `todo.neo_step`.** The 5-minute sweep raises it for every Neo-owned todo, next to the follow-up wake, which moves onto the entry in the same PR. One prompt line says what these wakes are.
3. **Wire: each producer, one PR each.** The core todo notes (`tell` in `service.ts`, which every `todo-runner.ts` note goes through), turn reports, stalled asks, driver health, and the coding pack's kinds. Each PR routes the producer through the entry and deletes that producer's own "already told" record in the same PR (for example `stalled_wake_at` for stalled asks, `pack_coding_daemon_merge_notices` for merge notices). An incident told just before its switch may be told once more; that is accepted.

Later, as its own small change: Neo's session subscribes to the PR topics of repos with open asks through the external events' topic subscriptions (`session_event_subscriptions`, `route-session-external-event`), and the route hands those events to the entry as `coding.pr_event`. That is how Neo learns of a merge done by another session.

## Limits and risks

- **Repeats that annoy.** A wrong owner row can repeat something Neo chose to leave. Neo holds the todo to stop it.
- **Silent drops.** Over-broad coverage can hide a real decision. Every drop is logged with its reason. The pass kinds are never gated.
- **Remote facts.** A PR can change after the last read. The entry only acts on its last read, and the next sweep corrects it within 5 minutes.
- **Linking.** Matching merges outside todos to an ask is a heuristic beyond the todo link. The digest names the candidates and lets Neo decide; it never closes anything.
- **Out of scope.** Worker-facing reminders and the front model's own catch-up.
