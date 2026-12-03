# Show blocked Codex turns as needs_you

A Codex turn can stop on a prompt from the app-server: a question
(`item/tool/requestUserInput`), an approval
(`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
`item/permissions/requestApproval`) or an MCP elicitation
(`mcpServer/elicitation/request`). These are JSON-RPC requests from the server
to its clients. They never reach the rollout journal, so the Codex Desktop
adapter keeps reporting `running` while the turn waits.

**Decision:** one daemon observer reads Codex thread status. A blocked turn
reads `needs_you`, never `running`. A finished turn reads `done` only on turn
evidence. Anything uncertain reads as `busy`. `waitingFor` carries the prompt
text. There is no `turnQuestion`, so Neo and the human use the existing
generic `needs_you` path. The human answers in Codex. The daemon never answers
these requests.

**Split.** The card lifecycle for live prompts gets a separate follow-up
design: second waits in one turn, the watcher's notice predicates, relay reuse
that does not depend on title wording, and compatibility with other
producers. It starts after #12294 and #12299 merge, so it builds on merged
behavior.

## Prerequisite: scheduler `busy`

`session-schedule-delivery.ts` has two `work.status` reads: the wake preflight
and the saved-receipt check inside external delivery. Its `refused` helper
throws on any reason other than `not_found` and `not_open`, so the `busy`
rejection below would throw.

- Preflight: map `busy` to `running` before that throw, so the wake is skipped
  as busy and the schedule survives.
- Receipt check: on `busy`, keep the saved receipt and return `unconfirmed`.
  This also covers `alwaysFire` sources, which skip the preflight gate.
- Test a thread that turns `busy` between the two reads.

## What the app-server gives us (Codex 0.173)

- `thread/status/changed` goes to every connection, only when the status
  changes, and carries no turn id. `active` carries the aggregate flags
  `waitingOnApproval` and `waitingOnUserInput`. Every prompt raises one,
  including prompts this observer cannot receive and non-blocking questions.
- `thread/resume` subscribes the caller. Its response holds a status sampled
  before it is sent, and the thread's turns with their status. When the thread
  is not active, Codex marks in-progress turns there as interrupted. Pending
  prompts are replayed after the response.
- `turn/started` and `turn/completed` carry the turn and go to subscribers. A
  disconnect drops every subscription of that connection.

## Facts

Per thread id, the observer keeps two kinds of fact. Each is tied to the
socket that produced it, and is fresh only while that socket is current.

- **Live fact:** an active status and the turn it belongs to. It has a turn
  only on proof: an unfenced resume response gives status and turn from one
  sample. While subscribed, `turn/started` sets the turn and a later edge
  keeps it until `turn/completed`. Any other edge clears the live fact's turn
  and marks the thread for reconciliation.
- **Terminal turns:** turn ids a resume response or `turn/completed` reported
  as completed, interrupted or failed. A turn never leaves that state, so
  these are kept even when a newer edge fences the response's status.

## What `status` publishes

The adapter reads the rollout's open turn as `open(T)`, `closed` or `unknown`.
Today `readActiveCodexTurn` returns `null` both for no open turn and for a
failed read. That becomes the explicit `unknown`, which never falls back to
raw recency. For a thread whose rollout is not `closed`, the first match wins:

1. Rollout `unknown`: `busy`.
2. `T` is a fresh terminal turn: `done`.
3. Fresh live fact for `T`, waiting: `needs_you`.
4. Fresh live fact for `T`, not waiting: `running`.
5. Otherwise: `busy`, and the thread is marked for reconciliation.

`busy` is a rejection. Callers already treat a failed read as no reading, and
the scheduler slice handles both of its reads. The rule runs in the adapter's
`status` wrapper, after the compaction `running` override.

`sessions()` and the Codex `find` listing read no rollout, so they are
approximate. They report `needs_you` when the thread's latest fresh live fact
is waiting, and the base status otherwise. `lastActivityAt` is the later of
the thread time and the observer's change stamp, which strictly increases. A
change from the observer or a rollout write therefore changes the session row
and the watcher's fingerprint, and the next direct `status` read decides.

## `waitingFor`

On a `needs_you` read, `waitingFor` is the newest recorded prompt for `T`, or
"Codex is waiting for you in the app.", cut to 200 characters after it is
built. Prompts are recorded only for the thread's current attach generation,
after its resume response and while no detach is pending. A detach, a new
attach or a socket drop clears them. The generic text shows until replay
refills them. Prompts without a turn id never count.

`requestUserInput` shows its questions, with only the `header` when
`isSecret`. Approvals show `Approve command: <command>`,
`Approve file changes` or `Approve permissions`, each plus `reason`.
Elicitations show their message, or `<serverName> needs input`. Command
approvals of kind `humanCommand` and user-verification elicitations never
reach this observer. They still raise the waiting flag, so the thread reads
`needs_you` with the generic text. An open non-blocking question also raises
the flag, so the thread reads `needs_you` while it is open.

## Ownership, attach and reconcile

`codex-live-requests.ts` owns the socket, the timers and the facts.
`drivers.ts` creates one observer per Codex adapter selection. When
`currentAdapters` swaps or drops the Codex adapter, it closes the old observer
first. `close` is also registered in `driverCleanup`.

`connectCodexAppServer` gains an `AbortSignal` and an `onClose` callback. An
abort closes the socket it allocated and rejects the pending connect.
`connectRecoveredCodexAppServer` passes the signal to both attempts and stops
after an abort. A close the observer asked for never schedules a retry. One
60 s deadline covers the socket, the recovery callback and `initialize`. On
the deadline, the observer aborts and stops waiting for recovery.

- **Wanted:** a subscription is wanted while the thread is waiting or marked
  for reconciliation. After each connect, every listed thread whose rollout is
  open or unknown is marked. Edges for unlisted threads are kept, and a
  waiting thread is marked when it appears in the list.
- **Attach:** `thread/resume` runs in the thread's serial queue with a new
  attach generation. Reconciliation ends only when the thread has a fresh live
  fact or a fresh terminal turn for its rollout turn. Until then it is retried
  (1 s, doubling, capped at 60 s), after a failed call or a fenced response.
  A resume that times out may still subscribe on the server, so the observer
  closes the socket and reconnects.
- **Detach:** `thread/unsubscribe` runs in the same queue once the thread is
  neither waiting nor marked. It carries its generation and is skipped if a
  newer attach has happened.
- **Drop:** every fact becomes stale and prompts are cleared. Reconnect uses
  the same backoff.

## Transport fix

`connectCodexAppServer` looks up every numeric `id` in its pending-call map.
Server requests use integer ids, so a prompt can resolve one of the daemon's
own calls with `undefined`. Messages that have both `method` and `id` go to a
request listener instead.

Tests: a fenced resume whose terminal turn still applies; a waiting edge while
the rollout moved to a new turn; an unknown rollout; an idle edge, then
interrupted turn evidence; a 300-character command; a prompt arriving during a
pending detach; a wait that starts during a socket drop; a resume timeout; an
old detach skipped after a newer attach; the deadline with a stalled recovery;
and the id collision.
