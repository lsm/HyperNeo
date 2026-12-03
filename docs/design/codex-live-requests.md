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
retirement. #12299 adds `turnQuestion` to the Codex status. This design adds
no Neo, prompt, schema or configuration change on top of them.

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
flight. `connectCodexAppServer` gains an `AbortSignal` that closes the socket
it allocated before `initialize`, and an `onClose` callback for a drop after
connecting. A close the observer asked for never schedules a retry.

Per thread, the observer keeps the latest affirmative status, the eligible
prompts it has received, and whether it received a non-blocking question.
Attach and detach run in a per-thread promise chain:

1. **Attach** (`thread/resume`) on a waiting status edge for a listed Codex work
   session. The response's `thread.status` becomes the thread's status.
2. **Record** each eligible prompt under its `requestId`. Drop it on
   `serverRequest/resolved`.
3. **Stay subscribed while the status is waiting**, even with no prompts
   recorded. Replay may still be in flight, and an excluded prompt can hold the
   flag while a new eligible one arrives without a status edge.
4. **Release** (`thread/unsubscribe`, clearing the thread's prompts) only on a
   status without a waiting flag, from an edge or a resume response, or on
   `turn/completed`.

## What the read paths publish

For each thread, in order:

1. If eligible prompts are recorded, `needs_you` with the oldest one.
2. If the status is waiting, no eligible prompt is recorded, and no non-blocking
   question was received, `needs_you` with a generic answer-in-app
   question: "Codex is waiting for you in the app." This covers replay still in
   flight and the excluded prompts that block a human.
3. Otherwise, the base status.

The read paths never drop a prompt because time passed or a sweep finished.
They drop it only on resolution, a status without a waiting flag, or the turn
ending. A specific prompt replaces the generic one when it arrives, and a new
question id makes the todo runner note it again.

## Reconnect and daemon restart

A dropped socket keeps every recorded prompt and status. The retry timer
reconnects with backoff (1 s, doubling, capped at 60 s). After a connect, the
observer attaches to each Codex work session whose rollout shows an open turn.
Each resume response's status then replaces the kept status. Replayed prompts
keep their request ids, so a kept prompt stays until step 2 or 4 drops it. A
kept prompt that was answered while the socket was down stays visible until
the thread stops waiting. That errs toward showing an answered prompt.

A fresh daemon has nothing recorded. Codex `sessions()` and `status` wait for
the observer's first sweep: every open-turn thread has a resume response, or
the first connect failed, bounded by the 30 s call timeout. Rule 2 then holds
a waiting thread at `needs_you` until its replay arrives, so the open relay
card never sees a transient `running`. When the replay arrives with the same
text, the #12294 dedupe reuses that card. A slow replay can add one generic
relay first.

## One live status decision

`codexLivePrompt(base, thread)` is a pure function implementing the three rules
above, with `turnQuestion` `{id, at, text, actions, answerInApp: true}`. It is
applied once on each read path:

- In `sessions()`, on `codexStatus` for each thread. The row's
  `lastActivityAt` becomes the later of the thread's time and the prompt's
  `at`. Sync saves only status and activity changes, so a replacement prompt
  still changes the row and wakes Neo.
- In the adapter's `status` wrapper, after the compaction `running` override.
  It is not a step inside `runCodexStatus`, because the wrapper writes over the
  pipeline's status.

The socket, subscriptions and sync scheduling stay at the edges of these paths
([ADR 0004](../adr/0004-superpipe-pipelines.md)).

| Method | `turnQuestion.text` | `actions` |
| --- | --- | --- |
| `requestUserInput` | each `question` (`header` only when `isSecret`) | option `label`s for one question |
| `commandExecution` | `Approve command: <command>` plus `reason` | `[]` |
| `fileChange` | `Approve file changes` plus `reason` | `[]` |
| `permissions` | `Approve permissions` plus `reason` | `[]` |
| `elicitation` | its message, or `<serverName> needs input` | `[]` |

`id` is `codex:<threadId>:<requestId>`, or `codex:<threadId>:waiting` for the
generic question. `at` is `startedAtMs` when present, else the time the
request or status arrived. `waitingFor` is `text` cut to 200 characters.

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
replay, resolve, a drop with kept prompts, a fresh start, close during
connect, an `isBlocking: false` question, and the id collision.
