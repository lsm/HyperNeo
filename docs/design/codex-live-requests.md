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

## Two prerequisite slices

**Scheduler.** `session-schedule-delivery.ts` has two `work.status` reads: the
wake preflight and the saved-receipt check inside external delivery. Its
`refused` helper throws on any reason other than `not_found` and `not_open`,
so `busy` throws today.

- Preflight: map `busy` to `running` before that throw, so the wake is skipped
  as busy and the schedule survives. Map `needs_you` with an `answerInApp`
  question to `needs_you`, not `done`, so ordinary wakes skip native prompts.
- Receipt check: on `busy`, keep the saved receipt and return `unconfirmed`.
  This also covers `alwaysFire` sources, which skip the preflight gate.
- Tests: both question kinds, and a thread that turns `busy` between the two
  reads. This also covers Copilot's native prompts from #12294.

**Wait boundary.** `neoTurnQuestionDue` notes a question only when its id
differs from the noted id. Today only retiring an open relayed card clears the
noted id. A second wait in one turn is missed if the human first pressed "I
answered in the app", or if the clear and the next wait both fell between
Neo's reads. `stageTurnQuestion` also records the question's `at`. A question
is due when its id differs or its `at` is later than the noted `at`. Existing
producers (Claude transcripts, Codex rollout asks from #12299, Copilot from
#12294) take `at` from a fixed journal timestamp per id, so they are
unaffected. When the
same id comes back with a later `at`, Neo relays again. The #12294 dedupe
reuses the card if it is still open.

## What the app-server gives us (Codex 0.173)

- `thread/status/changed` goes to every connection, only when the status
  changes, and carries no turn id. `active` carries the aggregate flags
  `waitingOnApproval` and `waitingOnUserInput`. Every prompt raises one,
  including prompts this observer cannot receive and non-blocking questions.
- `thread/resume` subscribes the caller. Its response holds a status sampled
  before it is sent, and the thread's turns with their ids, `startedAt` and
  status. When the thread is not active, Codex marks in-progress turns there as
  interrupted. Pending prompts are replayed after the response.
- `turn/started` and `turn/completed` carry the turn and go to subscribers. A
  disconnect drops every subscription of that connection.

## The question

`{id: "codex:<threadId>:<turnId>", at, text: "Codex is waiting for you in the app.", actions: [], answerInApp: true}`

`at` is the start of the current wait:

- the time the observer saw it start, when it saw the turn not waiting before;
- otherwise, the `at` it already holds for this turn;
- otherwise, the turn's `startedAt` from the resume response.

The last case is a wait whose start nobody saw. If Neo already noted this
turn, that `at` is not later, so the open card stays. This is the policy for a
missed interval: the same turn still waiting keeps its card. A different turn
has a different id, so the old card is retired and the new wait is noted. If
the thread is no longer waiting, the card is retired.

## Turn facts

Per thread id, the observer keeps a `fact`: a status, the turn it belongs to,
its source, and its socket. A fact belongs to a turn only on evidence:

- A resume response gives the turn: its in-progress turn when active,
  otherwise its newest turn with that turn's terminal status.
- `turn/started` gives the new turn. `turn/completed` gives a terminal status
  for its turn.
- An edge for a thread that was already active keeps the fact's turn. An edge
  from a non-active status to active has no turn until a resume or
  `turn/started` gives one.

A fact is **fresh** only on the current socket. The observer also keeps
`heldTurn` and its `at`, the identity of the question last published. Status
edges are recorded for every thread, listed or not. A thread that is waiting
before it appears in the Codex work list is reconciled when it appears.

## What the read paths publish

The adapter reads the rollout's open turn as `open(T)`, `closed` or `unknown`.
`unknown` is any failed or incomplete read. It is never treated as closed and
never falls back to raw recency. For a thread that is not `closed`,
`codexLivePrompt(rollout, thread)` returns the first match:

1. **Rollout `open(T)`, fresh active fact for `T`, waiting:** `needs_you` with
   the question for `T`.
2. **Rollout `open(T)`, fresh active fact for `T`, not waiting:** `running`.
3. **Rollout `open(T)`, fresh fact with a terminal status for `T`:** `done`.
4. **Anything else:** `status` rejects as `busy`. That covers an unknown
   rollout, no fact, a stale fact, and a fact for another turn or no turn.
   Callers treat a failed read as no reading, so Neo neither notes nor retires
   a card. The held card keeps its identity, and its turn is never reported as
   the new turn's fact. The thread is marked for reconciliation.

`status` applies this after the compaction `running` override. `sessions()`
and the Codex `find` listing read no rollout, so they apply a row version:
`needs_you` when the latest fresh fact is waiting or a status read would be
`busy`, otherwise the base status. `lastActivityAt` is the later of the thread
time and the observer's change stamp, which strictly increases. Every change
then writes the session row and changes the watcher's fingerprint, and the
following status read decides. The socket, subscriptions and sync scheduling
stay at the edges ([ADR 0004](../adr/0004-superpipe-pipelines.md)).

## Ownership, attach and reconcile

`codex-live-requests.ts` owns the socket, the timers and the thread state.
`drivers.ts` creates one observer per Codex adapter selection. When
`currentAdapters` swaps or drops the Codex adapter, it closes the old observer
first. `close` is also registered in `driverCleanup`.

`connectCodexAppServer` gains an `AbortSignal` and an `onClose` callback. An
abort closes the socket it allocated and rejects the pending connect.
`connectRecoveredCodexAppServer` passes the signal to both attempts and stops
after an abort. A close the observer asked for never schedules a retry. One
60 s deadline covers the socket, the recovery callback and `initialize`. On
the deadline, the observer aborts and stops waiting for recovery. Late results
from a socket that is no longer current are dropped.

- **Wanted:** a subscription is wanted while the thread is waiting or needs
  reconciliation. Reconciliation is needed for every listed thread with an
  open or unknown rollout turn after each connect, and whenever rule 4 applies.
- **Attach:** `thread/resume` runs in the thread's serial queue with a new
  attach generation. Its turn evidence is always applied. Its status is
  applied unless an edge for the thread arrived after the resume was sent.
  Reconciliation ends only when the thread has a fresh fact for its rollout
  turn. Until then it is retried (1 s, doubling, capped at 60 s), whether the
  call failed or succeeded without usable evidence.
- **Ambiguous timeout:** a resume that times out may still subscribe on the
  server. The observer then closes the socket and reconnects, so the server
  drops every subscription and the connect reconciliation starts clean.
- **Detach:** `thread/unsubscribe` runs in the same queue with the generation
  it releases. It is skipped if a newer attach has happened. It runs once the
  thread is neither waiting nor needing reconciliation.
- **Drop:** every fact becomes stale, held subscriptions are forgotten and
  pending prompts are cleared. `heldTurn` is kept. Reconnect uses the same
  backoff.

## Prompts and `waitingFor`

A prompt counts only if its `turnId` equals the rollout's open turn. Prompts
without a turn id never count. `requestUserInput` shows its questions, with
only the `header` when `isSecret`. Approvals show `Approve command: <command>`,
`Approve file changes` or `Approve permissions`, each plus `reason`.
Elicitations show their message, or `<serverName> needs input`. `waitingFor`
is the newest counted prompt, or the question's generic text, cut to 200
characters after it is built. A prompt is dropped on `serverRequest/resolved`,
`turn/completed` or a socket drop. Command approvals of kind `humanCommand`
and user-verification elicitations never reach this observer. They still
raise the waiting flag, so the question shows the generic text.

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

Tests: a second wait after "I answered in the app"; two waits between reads;
a waiting fact for T1 with the rollout at T2; an old clear with T2 waiting; a
resume whose status is fenced but whose turn evidence applies; a resume
timeout that closes the socket; an unknown rollout; a 300-character command;
a replayed prompt from an older turn; a wait that starts during a socket drop;
a daemon restart in the same turn and in a new turn; an old detach skipped
after a newer attach; the deadline with a stalled recovery; and the id
collision.
