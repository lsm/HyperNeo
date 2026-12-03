# Show live Codex prompts to Neo while a turn is blocked

A Codex turn can stop on a prompt from the app-server: a question
(`item/tool/requestUserInput`), an approval
(`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
`item/permissions/requestApproval`) or an MCP elicitation
(`mcpServer/elicitation/request`). These are JSON-RPC requests from the server
to its clients. They never reach the rollout journal, so the Codex Desktop
adapter keeps reporting `running` while the turn waits.

**Decision:** one daemon observer reads Codex thread status. While a thread's
open turn is waiting, the adapter reports `needs_you` with one turn-scoped
answer-in-app question. The question's id and text never depend on individual
prompts. The prompts received only fill `waitingFor`. The human answers in
Codex. The daemon never answers these requests.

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
  changes. `active` carries the aggregate flags `waitingOnApproval` and
  `waitingOnUserInput`. Every prompt raises one, including prompts this
  observer cannot receive and non-blocking questions.
- `thread/resume` subscribes the caller. Its response holds a status sampled
  before it is sent, and the thread's turns. When the thread is not active,
  Codex marks in-progress turns there as interrupted. Pending prompts are
  replayed after the response. A disconnect drops every subscription of that
  connection.

## The question

`{id: "codex:<threadId>:<turnId>", at, text: "Codex is waiting for you in the app.", actions: [], answerInApp: true}`

The turn id comes from the rollout's open `task_started`. `at` is when the
observer first saw the current wait, and resets when a wait ends. A later
wait therefore passes the due gate's `at > anchor` check. The text is generic, so it is never
stale. `waitingFor` holds the newest received prompt that is still pending on
the current socket, if any. Otherwise it holds the same generic text.
`waitingFor` is recomputed on every read and never staged into a card.

Card lifecycle, using the existing #12294 path:

- **A wait starts:** Neo notes the id and relays one card.
- **The wait ends:** the question disappears, Neo retires the card, and the
  retirement clears the noted id (`restartLadder` in `todo-runner.ts`).
- **A later wait in the same turn:** it reuses the id. The noted id was
  cleared, so Neo notes it again and opens a new card. This needs the first
  wait's card to have been relayed. Otherwise the noted id stays, and the
  thread still reports `needs_you` without a new note.
- **A wait that spans a disconnect or daemon restart:** if the same turn is
  still waiting, the id is unchanged, so the open card stays. Its text is
  still true. If the turn changed, the id changes, so the old card is retired
  and the new wait is noted. If the thread is no longer waiting, the card is
  retired.

## Thread state

Per thread id, the observer keeps:

- `fact`: the latest status, where it came from (an edge or a resume
  response), and the attempt it belongs to;
- `fresh`: true only when `fact` was observed on the current socket;
- `heldTurn`: the turn id of the question last published. Rule 1 sets it and
  rules 2 and 3 clear it. It survives socket drops, so a card keeps its
  identity until a fresh status replaces it;
- `want` and `have`: whether a subscription is wanted, and the attach
  generation actually held on the current socket;
- `stamp`: the daemon time of the last change, strictly increasing.

Status edges are recorded for every thread, listed or not. A thread that is
waiting before it appears in the Codex work list is attached when it appears.

## What the read paths publish

`codexLivePrompt(base, rolloutTurn, thread)` is a pure function. For a thread
whose rollout shows an open turn:

1. **Fresh, active and waiting:** `needs_you` with the turn's question.
2. **Fresh and active, not waiting:** the base status.
3. **Fresh resume response whose turns show the rollout's open turn as
   interrupted, completed or failed:** `done`. This is evidence about that
   turn, so it covers stale turns after an app-server restart.
4. **Not fresh, `heldTurn` equals the rollout's open turn:** `needs_you` with
   that turn's question. The card keeps its identity until reconciliation.
5. **Anything else:** `status` rejects as `busy`. That covers no fact yet, a
   stale non-waiting fact, and an idle, not-loaded or system-error status
   without the turn evidence in rule 3. Callers treat a failed read as no
   reading, so Neo neither notes nor retires a card. `sessions()` and `find`
   report `needs_you`.

An idle, not-loaded or system-error edge for an open rollout turn makes the
thread wanted for reconciliation, so a resume gathers the rule 3 evidence.

The function is applied once on each read path. In `sessions()` and the Codex
`find` listing, `lastActivityAt` is the later of the thread time and `stamp`.
Every change then writes the session row and changes the watcher's
status/activity fingerprint. In the adapter's `status` wrapper, it runs after
the compaction `running` override. The socket, subscriptions and sync
scheduling stay at the edges ([ADR 0004](../adr/0004-superpipe-pipelines.md)).

## Ownership, attach and reconcile

`codex-live-requests.ts` owns the socket, the timers and the thread state.
`drivers.ts` creates one observer per Codex adapter selection. When
`currentAdapters` swaps or drops the Codex adapter, it closes the old observer
first. `close` is also registered in `driverCleanup`.

`connectCodexAppServer` gains an `AbortSignal` and an `onClose` callback. An
abort closes the socket it allocated and rejects the pending connect.
`connectRecoveredCodexAppServer` passes the signal to both attempts and stops
after an abort. A close the observer asked for never schedules a retry.

- **Want** a subscription while the thread is waiting, or needs
  reconciliation. Reconciliation is needed after a non-active edge for an open
  turn, and for every listed open-turn thread after each connect.
- **Attach** (`thread/resume`) runs in the thread's serial queue with a new
  attach generation. Its response sets `fact` only if no edge for the thread
  arrived after the resume was sent. A failed attach is retried while it is
  still wanted (1 s, doubling, capped at 60 s).
- **Detach** (`thread/unsubscribe`) runs in the same queue, carrying the
  generation it releases. It is skipped if a newer attach has happened since.
  It runs once the thread is neither waiting nor needing reconciliation.
- **Connect** has one 60 s deadline covering the socket, the recovery callback
  and `initialize`. On the deadline, the observer aborts the connect and stops
  waiting for the recovery callback. A late result from that attempt is
  dropped. Everything is tied to the socket that produced it. A socket that is
  no longer current cannot change state.
- **Drop:** every `fact` becomes not fresh and every `have` is cleared, while
  `heldTurn` is kept. Pending prompts are cleared, so `waitingFor` falls back
  to the generic text until replay refills it. Reconnect uses the same
  backoff.

## Prompts and `waitingFor`

`requestUserInput` shows its questions, with only the `header` when
`isSecret`. Approvals show `Approve command: <command>`,
`Approve file changes` or `Approve permissions`, each plus `reason`.
Elicitations show their message, or `<serverName> needs input`. A prompt is
dropped on `serverRequest/resolved`, `turn/completed` or a socket drop.
Command approvals of kind `humanCommand` and user-verification elicitations
never reach this observer. They still raise the waiting flag, so the turn's
question appears with the generic text.

An open non-blocking question also raises `waitingOnUserInput`, so the thread
reports `needs_you` while it is open. This is accepted as the cost of never
hiding a blocking prompt behind the aggregate flag.

## How the answer flows back

Only in Codex, as in #12294. A Codex prompt takes the first client response,
so a daemon answer would race Desktop without a handler or admission gate.

## Transport fix

`connectCodexAppServer` looks up every numeric `id` in its pending-call map.
Server requests use integer ids, so a prompt can resolve one of the daemon's
own calls with `undefined`. Messages that have both `method` and `id` go to a
request listener instead.

Tests: a fake socket for an edge before listing; a resume fenced by a newer
edge; a wait that starts during a socket drop; a second wait in one turn; an
idle edge, then a resume with the turn interrupted; a held card across a daemon
restart with the same turn and with a new turn; a failed attach retried; an old
detach skipped after a newer attach; the deadline with a stalled recovery;
close during each connect attempt; the find listing; and the id collision.
