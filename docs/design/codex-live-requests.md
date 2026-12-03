# Show live Codex prompts to Neo while a turn is blocked

A Codex turn can stop on a prompt from the app-server: a question
(`item/tool/requestUserInput`), an approval
(`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
`item/permissions/requestApproval`) or an MCP elicitation
(`mcpServer/elicitation/request`). These are JSON-RPC requests from the server
to its clients. They never reach the rollout journal, so the Codex Desktop
adapter keeps reporting `running` while the turn waits.

**Decision:** one daemon observer subscribes to Codex threads that report a
waiting state. It keeps their pending prompts in memory. The adapter projects
the oldest one as `needs_you` with an `answerInApp` `turnQuestion`. The human
answers in Codex. The daemon never answers these requests.

**Builds on #12294 and #12299, and lands after both merge.** #12294 adds
`answerInApp` questions, the native-prompt relay card, todo wait and card
retirement. #12299 adds `turnQuestion` to the Codex status. Scheduled delivery
needs the compatibility fix below before the live producer is enabled.

## Live and ended-turn questions

`answerInApp: true` means the turn is still blocked in its native app.
Questions without that flag keep the ended-turn behavior, where a reply can
start a new turn. #12294 updates the work schema and Neo's relay, todo wait
and worker status readers for that distinction.

`session-schedule-delivery.ts` still maps every `needs_you` with a
`turnQuestion` to `done`. Before wiring the Codex producer, restrict that
conversion to questions without `answerInApp`. For native prompts, preserve
`needs_you` so the existing scheduler gate skips ordinary wakes. The explicit
`alwaysFire` policy is unchanged. Keep this fix in a separate prerequisite
slice and cover both question kinds through scheduled delivery.

## What the app-server gives us (Codex 0.173)

- `thread/status/changed` goes to every connection, but only when the status
  changes. An `active` status carries `waitingOnApproval` or
  `waitingOnUserInput`.
- Prompts go only to connections subscribed to the thread. A `thread/resume`
  response carries `thread.status`. Pending prompts are replayed after the
  response, asynchronously, with no completion message. Unsubscribing cancels
  the replay.
- `serverRequest/resolved {threadId, requestId}` goes to subscribers when any
  client answers.
- Replay reads the running app-server's in-memory callbacks. It covers a daemon
  restart against the same app-server. When the app-server itself restarts,
  its pending prompts and their turns are gone, so there is nothing to replay.

## Which prompts are projected

Only blocking prompts that the observer can receive:

- `item/tool/requestUserInput` with `isBlocking: true`. The waiting flag rises
  for non-blocking ones too, so the flag alone is not enough.
- The three `requestApproval` methods, except command approvals of kind
  `humanCommand`. Those go only to clients that declare
  `requiredHumanApproval`, and the observer does not declare it.
- `mcpServer/elicitation/request`, except user-verification elicitations. Those
  go only to the app that owns the ceremony.

The observer never sees the excluded approval and verification prompts. They
still raise the waiting flag, so they get only the generic question below.
Legacy v1 approvals and other server requests are ignored.

## Ownership and lifecycle

`codex-live-requests.ts` owns the socket, the retry timer and the per-thread
state. `drivers.ts` creates one observer for each Codex adapter selection and
passes its pure read to the adapter. When `currentAdapters` swaps or drops the
Codex adapter, it closes the old observer first. The observer's `close` is also
registered in `driverCleanup`.

`close` sets a closed flag, clears the retry timer and aborts any connect in
flight. `connectCodexAppServer` gains an `AbortSignal`. An abort closes the
socket it allocated before `initialize` and rejects the pending connect.
`connectRecoveredCodexAppServer` passes the same signal to both attempts and
does not retry after an abort. `onClose` reports a drop after connecting. A
close the observer asked for never schedules a retry.

Per thread, the observer keeps:

- the latest affirmative status, with its two flags read separately;
- eligible prompts by `requestId`, split into approvals (approval and
  elicitation methods) and inputs;
- open non-blocking inputs by `requestId`;
- a change stamp: the daemon time of the last change, strictly increasing.

Attach and detach run in a per-thread promise chain:

1. **Attach** (`thread/resume`) on a waiting status edge for a listed Codex work
   session. The response's `thread.status` becomes the thread's status.
2. **Record** each prompt under its `requestId`. Drop it on
   `serverRequest/resolved`.
3. **Stay subscribed while the status is waiting**, even with nothing
   recorded. Replay may still be in flight, and an excluded prompt can hold the
   flag while a new eligible one arrives without a status edge.
4. **Release** (`thread/unsubscribe`, clearing the thread's prompts) only on a
   status without a waiting flag, from an edge or a resume response, or on
   `turn/completed`.

## The sweep

On start and after each reconnect, the observer attaches to every Codex work
session whose rollout shows an open turn. A thread is **unknown** from the
start of the sweep until its resume response arrives. One deadline covers the
whole sweep: 60 s from the start of the connect, including socket open,
`initialize` and every resume. A failed connect or a drop during the sweep
ends it early. Threads still unknown when the sweep ends become
**unobserved**. They stay unobserved until a later sweep reaches them.

A dropped socket keeps every recorded prompt and status. The retry timer
reconnects with backoff (1 s, doubling, capped at 60 s). Replayed prompts keep
their request ids. A kept prompt that was answered while the socket was down
stays visible until the thread stops waiting, which errs toward showing it.

## What the read paths publish

For each Codex thread with an open turn, the first rule that matches:

1. **Eligible prompt recorded:** `needs_you` with the oldest one.
2. **Unknown**, or waiting with nothing recorded during the first 60 s after
   the resume response: `status` rejects as `busy`. A failed status read gives
   the todo runner no live reading, so it neither notes a question nor retires
   a card. `sessions()` reports `needs_you` with no question.
3. **Waiting, no eligible prompt to match a flag:** `needs_you` with the
   generic answer-in-app question "Codex is waiting for you in the app."
   `waitingOnApproval` with no recorded approval matches, for example a
   `humanCommand` approval the observer cannot receive. `waitingOnUserInput`
   matches only when no eligible input and no open non-blocking input are
   recorded. A non-blocking input therefore never hides a pending approval,
   and it stops counting once resolved.
4. **Unobserved:** the same generic question, worded "HyperNeo cannot see this
   Codex thread's prompts. Check it in the app."
5. **Otherwise:** the base status.

The read paths never drop a prompt because time passed or a sweep finished.
Rule 2 is the only state that publishes no identity. A restarted daemon
therefore shows no replacement question before the replay arrives. When the
replayed request has the same id as the noted question, the existing card stays.

## One live status decision

`codexLivePrompt(base, thread, now)` is a pure function implementing the five
rules. It is applied once on each read path:

- In `sessions()`, on `codexStatus` for each thread. The row's
  `lastActivityAt` is the later of the thread's time and its change stamp.
  Every prompt change gets a new stamp, later than any value saved before, so
  sync always writes the row and notifies Neo. Equal rollout times cannot hide
  a replacement.
- In the adapter's `status` wrapper. Await `runCodexStatus`, compute the base
  result including the compaction `running` override, then apply
  `codexLivePrompt` to the successful result before returning it.

The socket, subscriptions and sync scheduling stay at the edges of these paths
([ADR 0004](../adr/0004-superpipe-pipelines.md)).

| Method | `turnQuestion.text` | `actions` |
| --- | --- | --- |
| `requestUserInput` | each `question` (`header` only when `isSecret`) | option `label`s for one question |
| `commandExecution` | `Approve command: <command>` plus `reason` | `[]` |
| `fileChange` | `Approve file changes` plus `reason` | `[]` |
| `permissions` | `Approve permissions` plus `reason` | `[]` |
| `elicitation` | its message, or `<serverName> needs input` | `[]` |

`id` is `codex:<threadId>:<requestId>`, or `codex:<threadId>:waiting` and
`codex:<threadId>:unobserved` for the generic questions. `at` is the daemon
time the request id was first received, or the time the rule began to apply.
A prompt received after the todo's last send passes the due gate's
`at > anchor` check even when Codex started it earlier. A replay keeps its id, so it is not noted twice.
`waitingFor` is `text` cut to 200 characters.

## How the answer flows back

Only in Codex, as in #12294. A Codex prompt takes the first client response,
so a daemon answer would race Desktop without a handler or admission gate. The
card closes when the prompt is dropped and the next read has no `turnQuestion`.

## Transport fix

`connectCodexAppServer` looks up every numeric `id` in its pending-call map.
Server requests use integer ids, so a prompt can resolve one of the daemon's
own calls with `undefined`. Messages that have both `method` and `id` go to a
request listener instead, never to the pending map.

Tests: a fake socket for status edges, a waiting attach with late or no
replay, resolve, a drop with kept prompts, a fresh start before and after the
deadline, close during each connect attempt, a non-blocking input beside a
hidden approval (also across a reconnect), two prompts with equal rollout
times, and the id collision.
