# Show live Codex prompts to Neo while a turn is blocked

A Codex turn can stop on a prompt from the app-server: a question
(`item/tool/requestUserInput`), an approval
(`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
`item/permissions/requestApproval`) or an MCP elicitation
(`mcpServer/elicitation/request`). These are JSON-RPC requests from the server
to its clients. They never reach the rollout journal, so the Codex Desktop
adapter keeps reporting `running` while the turn waits.

**Decision:** one daemon observer watches Codex thread status. While a thread's
open turn is waiting, the adapter reports `needs_you` with one answer-in-app
question for that wait. Its identity comes from the thread and turn, not from
individual requests. Received prompts only supply the question's text. The
human answers in Codex. The daemon never answers these requests.

**Builds on #12294 and #12299, and lands after both merge.** #12294 adds
`answerInApp` questions, the native-prompt relay card, todo wait and card
retirement. #12299 adds `turnQuestion` to the Codex status.

**One scheduler slice lands first.** `session-schedule-delivery.ts` has two
`work.status` reads: the wake preflight and the saved-receipt check inside
external delivery. Its `refused` helper throws on any reason other than
`not_found` and `not_open`, so `busy` throws today.

- Preflight: map `busy` to `running` before that throw, so the wake is skipped
  as busy and the schedule survives. Map `needs_you` with an `answerInApp`
  question to `needs_you`, not `done`, so ordinary wakes skip native prompts.
- Receipt check: on `busy`, keep the saved receipt and return `unconfirmed`.
  This also covers `alwaysFire` sources, which skip the preflight gate.
- Tests: both question kinds through scheduled delivery, and a thread that
  turns `busy` between the preflight and the receipt check.

The same slice covers Copilot's native prompts from #12294.

## What the app-server gives us (Codex 0.173)

- `thread/status/changed` goes to every connection, but only when the status
  changes. An `active` status carries the aggregate flags
  `waitingOnApproval` and `waitingOnUserInput`. Every prompt raises one,
  including the ones this observer cannot receive.
- Prompts go only to connections subscribed to the thread. A `thread/resume`
  response carries a status sampled before the response is sent. Pending
  prompts are replayed after it in request-id order, with no completion
  message.
- `serverRequest/resolved {threadId, requestId}` goes to current subscribers.
- Request ids restart at zero in each app-server process. Pending prompts do
  not survive an app-server restart, and Codex marks the old turns interrupted.

## Thread state

The observer keeps, per thread id:

- `status`: the latest status and the sequence number of the edge or resume
  that set it. A resume response applies only if no edge for that thread
  arrived after the resume was sent.
- `prompts`: received prompts by request id, each with its turn id, for text
  only.
- `ended`: how many waits the observer has seen end in the current turn.
- `stamp`: the daemon time of the last change, strictly increasing.

The observer records status edges for every thread, listed or not. A thread
that is waiting before it appears in the Codex work list is attached when it
appears.

## What the read paths publish

`codexLivePrompt(base, thread)` is a pure function. For a thread whose rollout
shows an open turn:

1. **No status yet** (fresh daemon, or not yet reached by a sweep): `status`
   rejects as `busy`. Callers treat that as no reading, so Neo neither notes nor
   retires a card. `sessions()` and `find` report `needs_you`.
2. **Active and waiting:** `needs_you` with the turn's question.
3. **Active, not waiting:** the base status.
4. **Idle, set after the open turn's `task_started` time:** that turn is over,
   so the status is `done`. This covers stale turns after an app-server
   restart, which the resume response marks interrupted. An idle status from
   before the turn started is older than the turn, so rule 3 applies instead.
5. **Not loaded or system error:** the base status. The thread may run in
   another Codex process.

The turn's question is
`{id: "codex:<threadId>:<turnId>:<ended>", at, text, actions: [], answerInApp: true}`.
The turn id comes from the rollout's open `task_started`. `at` is when the
observer first saw this wait. `text` is "Codex is waiting for you in the app."
followed by the text of the oldest received prompt from that turn, if any.

Every Neo-visible change is now backed by evidence about the wait itself:

- A replay, a late prompt, an answered prompt or an invisible prompt changes
  only the text. It never changes the id, so no card is retired.
- The id changes only when the thread stops waiting or the turn changes. The
  first comes from a status edge or a fenced resume response. The second comes
  from the rollout.
- A new turn has a new turn id, so reused request ids never collide.

A non-blocking question raises `waitingOnUserInput` too. While it is open, the
thread reports `needs_you`, because Codex reports it as waiting on the human.

Known limit: `ended` lives in memory. If the daemon restarts between two waits
in the same turn, the next wait reuses suffix 0. An open card from the earlier
wait is then retired and the wait is noted again as a new card.

## Applying it

The function is applied once on each read path:

- `sessions()`, for session sync. `lastActivityAt` is the later of the thread
  time and `stamp`, so every change writes the row and notifies Neo.
- The Codex `find` listing, with the same status and `lastActivityAt`. The
  unassigned-session watcher fingerprints these two fields, so it reads the
  session when they change.
- The adapter's `status` wrapper, after the compaction `running` override.

The socket, subscriptions and sync scheduling stay at the edges
([ADR 0004](../adr/0004-superpipe-pipelines.md)).

## Ownership, attach and sweep

`codex-live-requests.ts` owns the socket, the retry timer and the thread state.
`drivers.ts` creates one observer per Codex adapter selection. When
`currentAdapters` swaps or drops the Codex adapter, it closes the old observer
first. `close` is also registered in `driverCleanup`.

`connectCodexAppServer` gains an `AbortSignal` and an `onClose` callback. An
abort closes the socket it allocated and rejects the pending connect.
`connectRecoveredCodexAppServer` passes the signal to both attempts and stops
after an abort. Every callback is tied to the socket that produced it. Results
from a socket that is no longer current are dropped, so nothing from an
earlier sweep can change a later one. A close the observer asked for never
schedules a retry.

- **Attach** (`thread/resume`) when a listed thread is waiting. Stay subscribed
  while it is waiting, even with no prompts received.
- **Detach** (`thread/unsubscribe`) on a status that is not waiting, or on
  `turn/completed`. Clear that turn's prompts and count the ended wait.
- **Sweep** on connect: resume every listed thread with an open rollout turn
  that has no status yet. The sweep has one 60 s deadline from the start of
  the connect. On the deadline, the observer aborts the connect if it is still
  pending and closes the socket. The retry timer then starts the next attempt.
  While any open-turn thread has no status, the observer sweeps again every
  60 s.
- **Reconnect** with backoff (1 s, doubling, capped at 60 s). A dropped socket
  keeps every status, so rule 1 never applies to a thread that was already
  observed.

## Which prompts give text

`requestUserInput` (its questions, with only the `header` when `isSecret`),
the three approval methods (`Approve command: <command>`,
`Approve file changes`, or `Approve permissions`, each plus `reason`), and
elicitations with a turn id (the message, or `<serverName> needs input`).
Elicitations without a turn block no turn. Prompts the observer never receives
are command approvals of kind `humanCommand`, which go only to clients that
declare `requiredHumanApproval`, and user-verification elicitations, which go
only to their owner. They still raise the waiting flag, so the turn's question
appears without their text.

## How the answer flows back

Only in Codex, as in #12294. A Codex prompt takes the first client response,
so a daemon answer would race Desktop without a handler or admission gate.

## Transport fix

`connectCodexAppServer` looks up every numeric `id` in its pending-call map.
Server requests use integer ids, so a prompt can resolve one of the daemon's
own calls with `undefined`. Messages that have both `method` and `id` go to a
request listener instead.

Tests: a fake socket for an edge before listing, a resume fenced by a newer
edge, a replay and a resolve that keep the id, a second wait in one turn, idle
after an app-server restart, a fresh daemon before and after its sweep, the
deadline aborting a stalled connect, close during each connect attempt, the
find listing, and the id collision.
