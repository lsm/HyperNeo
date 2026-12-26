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

## Prerequisite: callers that must tolerate `busy`

Today Codex `status` never refuses an existing thread. This design adds a
`busy` refusal, so one slice lands first to make its callers tolerate it.

**Scheduler.** `session-schedule-delivery.ts` has two `work.status` reads: the
wake preflight and the saved-receipt check inside external delivery. Its
`refused` helper throws on any reason other than `not_found` and `not_open`.

- Preflight: map `busy` to `running` before that throw, so the wake is skipped
  as busy and the schedule survives.
- Receipt check: on `busy`, keep the saved receipt and return `unconfirmed`.
  This also covers `alwaysFire` sources, which skip the preflight gate.
- Test a thread that turns `busy` between the two reads.

**Session link and follow.** `readNeoSessionSource` (`neo.session.link` and
`neo.session.follow`) reads `work.status` only for the title and link. It maps
every refusal except `not_found` to `unavailable`. On `busy`, it looks the ref
up with the same query the todo-target lookup uses: `work.find` with the full
`ref.id` as `idPrefix`, `adapters: [ref.adapter]`, `includeClosed: true` and
`localOnly` unless the ref names a daemon. It accepts only a row with the same
adapter, daemon and id. Test link and follow on a `busy` thread that is beyond
the per-folder listing limit, and on a ref from a paired daemon.

**Assigned worker (work start and todo queue).** A `busy` refusal means the
worker exists and is live, but its state is unconfirmed. Wherever these paths
read the todo's assigned worker, `busy` counts as `running`, and the known ref
is kept:

- `reuseIdleWorker`, cross-adapter reuse: switch to the assigned worker's
  adapter instead of returning the refusal as the start result.
- `reuseIdleWorker`, missing-prior read (a worker beyond the listing cap): add
  the known ref as a `running` candidate instead of dropping it.
- `reuseIdleWorker`, busy-role probe: set the busy role instead of falling
  back to the listed status.
- `reuseIdleWorker`, candidate loop: for the prior worker, queue the input
  with `todoWorker.wait` and return `worker_busy`.
- Todo queue, `readBusyWorkers`: a synced row that says `running` or
  `queued` still holds the send at once. Any other synced row no longer
  releases it by itself, because the row is saved by a separate sync job and
  can be stale. The queue then reads `status` directly. A `busy` refusal
  holds the send. A successful non-busy result releases it. Any other refusal,
  such as `not_found`, releases it as today, so `work.send` fails fast. This
  costs one extra status read per release, for every adapter.
- Neo's ordinary local `work.send` and `queue` (not `steer`): the daemon wires
  `queueInput`, so `queueOrdinaryInput` accepts the input with an input id
  before `requireFreeWorker` runs. That contract does not change. The
  worker-input job then reads status. A `busy` refusal already makes it wait,
  because a refusal gives no live reading. A settled `needs_you` fails the
  input as "waiting on the human", as for any such worker today. No change is
  needed on this path; it is pinned by tests.
- Neo's `steer`, and sends when `queueInput` is not wired, `requireFreeWorker`:
  a `busy` refusal takes the running branch. The input is queued with
  `todoWorker.wait` and the result is `worker_busy`, instead of going straight
  to Codex. Other refusals keep today's route.

Tests: cross-adapter and same-adapter starts with the assigned worker missing
from the listing, listed as `needs_you`, and refusing `busy`. A queued send
whose saved row still says `needs_you` or `done`, with sync held back, while
direct status refuses `busy`: the send stays held. The same with
`not_found`: the send is released and fails fast. With `queueInput` wired, a
Neo send to a `busy` Codex worker is accepted and its job waits without a
native send, then sends once status reads `done`. A Neo `steer`
to a `busy` worker returns `worker_busy`.

The other `work.status` callers already treat a refusal as no reading:

- the todo runner notes and retires nothing;
- worktree cleanup marks the row unreadable;
- todo release keeps the worker as `worker_folder_unknown`;
- answer delivery records no receipt and checks again later.

## What the app-server gives us (Codex 0.173)

- `thread/status/changed` goes to every connection, only when the status
  changes, and carries no turn id. `active` carries the aggregate flags
  `waitingOnApproval` and `waitingOnUserInput`. Every prompt raises one,
  including prompts this observer cannot receive and non-blocking questions.
- `thread/resume` subscribes the caller. Its response holds a status sampled
  before it is sent, and the thread's latest 50 turns with their status. The
  whole history is left out: a very long chat cannot send it in time. When the
  thread is not active, Codex marks in-progress turns there as interrupted.
  Pending prompts are replayed after the response.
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
- **Edges are provisional:** Codex sends each status edge from its own task
  after releasing its status lock, so edges can arrive in either order. An
  older clear can follow a newer wait, and an older wait can follow a clear
  and the resume that confirmed it. Every edge that disagrees with the last
  resume snapshot therefore marks the thread for reconciliation. Until that
  check completes, the thread reads `busy` either way.
  Only a resume sent after the latest edge arrived settles the waiting flags.
  Once edges stop, the next such resume decides, so no edge order leaves a
  lasting `needs_you` or `running`.
- **Terminal turns:** turn ids a resume response or `turn/completed` reported
  as completed, interrupted or failed. A turn never leaves that state, so
  these are kept even when a newer edge fences the response's status.

## What `status` publishes

The adapter reads the rollout's open turn as `open(T)`, `closed` or `unknown`.
Today `readActiveCodexTurn` returns `null` both for no open turn and for a
failed read. That becomes the explicit `unknown`, which never falls back to
raw recency. For a thread whose rollout is not `closed`, the first match wins:

1. Rollout `unknown`: a fresh live fact settled by a resume with no
   reconciliation pending decides (`needs_you` if waiting, `running` if
   active, `done` if idle). Otherwise `busy`. A missing or unreadable rollout
   then cannot hold a thread at `busy` once the observer settles it.
2. `T` is a fresh terminal turn: `done`.
3. Fresh live fact for `T`, waiting, settled by a resume with no
   reconciliation pending: `needs_you`.
4. Fresh live fact for `T`, not waiting, settled by a resume with no
   reconciliation pending: `running`.
5. Otherwise: `busy`, and the thread is marked for reconciliation (by the
   effect step below).

`busy` is a rejection. The prerequisite slice changes the callers that
did not tolerate it.

The rule ends `codex-work-status` in three stages
([ADR 0004](../adr/0004-superpipe-pipelines.md)):

1. A pure decision stage writes a `decision` output as data, not a reason arm.
   Its inputs are the described outcome, the rollout turn read, the observer's
   facts for the thread, and a `compacting` flag. The compaction override
   moves out of the adapter's `status` wrapper into this stage. The precedence
   is visible in one place: rules 1 to 5 first, then `compacting` turns a base
   `running` or `done` into `running`. Compaction runs only on idle threads, so
   it never meets a live wait.
2. An effect stage reads `decision` and asks the observer to reconcile the
   thread when it is `busy`.
3. A final gate maps `decision` to `result:outcome`, returning the `busy`
   rejection only now.

A test pins a rule 5 read that both returns `busy` and requests
reconciliation.

`sessions()` and the Codex `find` listing read no rollout, so they are
approximate. They report `running` when the thread is marked for
reconciliation, which takes priority. Otherwise they report `needs_you` when
the latest fresh live fact is a settled wait, and the base status otherwise.
While reconciliation is pending, the row says `running` and the direct read
refuses `busy`. Both hold the queue, whatever row is still saved. Only a
settled wait reads `needs_you`. The queue may then release as for any worker
that needs the human, and the worker-input job fails the input as "waiting on
the human", as it does today. A runtime
test covers a saved `done` or `needs_you` row with sync held back. A new
waiting edge starts reconciliation, and the direct read refuses `busy`, so the
send stays held. After a resume settles the wait, the send is released.

When an observer change alters what a thread reports, its `lastActivityAt` becomes
one more than the value last published for it, or the thread time if that is
later. That changes the session row and the watcher's fingerprint. Rollout
writes reach these listings only through the thread time in Codex's SQLite
state. Listing changes are prompts for a direct `status` read, not a
guaranteed notice. The direct read decides.

## `waitingFor`

On a `needs_you` read, `waitingFor` is the newest recorded prompt for `T`, or
"Codex is waiting for you in the app.", cut to 200 characters after it is
built. Prompts are recorded only for the thread's current attach generation,
from the moment its resume is sent (a replay can share a socket read with the
response) and while no detach is pending.
`serverRequest/resolved` removes the matching request id. A detach, a new
attach or a socket drop clears them all. The generic text shows until replay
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
- **Detach:** `thread/unsubscribe` runs in the same queue once the thread is
  neither waiting nor marked. It carries its generation and is skipped if a
  newer attach has happened.
- **Ambiguous timeout:** a resume or unsubscribe that times out may still take
  effect on the server later. The observer then closes the socket and
  reconnects. The server drops every subscription of the old connection, and
  the connect reconciliation starts clean.
- **Drop:** every fact becomes stale and prompts are cleared. Reconnect uses
  the same backoff.

## Transport fix

`connectCodexAppServer` looks up every numeric `id` in its pending-call map.
Server requests use integer ids, so a prompt can resolve one of the daemon's
own calls with `undefined`. Messages that have both `method` and `id` go to a
request listener instead.

Tests: two overlapping prompts where the newer one resolves first; an older
clear arriving after a newer wait; an older wait arriving after a clear and
its confirming resume; an unsubscribe timeout;
a fenced resume whose terminal turn still applies; a waiting edge while
the rollout moved to a new turn; an unknown rollout; an idle edge, then
interrupted turn evidence; a 300-character command; a prompt arriving during a
pending detach; a wait that starts during a socket drop; a resume timeout; an
old detach skipped after a newer attach; the deadline with a stalled recovery;
and the id collision.
