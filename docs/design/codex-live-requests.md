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
  response carries `thread.status`. The pending prompts are replayed after the
  response, and only when some are pending.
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

The excluded prompts, legacy v1 approvals and other server requests keep
today's behavior.

## Ownership and lifecycle

`codex-live-requests.ts` owns the socket, the retry timer and the in-memory
entries. `drivers.ts` creates one observer for each Codex adapter selection and
passes its pure read to the adapter. When `currentAdapters` swaps or drops the
Codex adapter, it closes the old observer first. The observer's `close` is also
registered in `driverCleanup`, so it closes on daemon shutdown.
`connectCodexAppServer` gains an `onClose` callback, so the observer learns
about a dropped socket after connecting.

Attach and detach for one thread run in a per-thread promise chain, in order:

1. **Attach** on a waiting status edge for a listed Codex work session:
   `thread/resume {threadId}`. If the response status has no waiting flag,
   detach right away. This covers an attach that gets no replay and no later
   status edge.
2. **Record** each eligible prompt for the thread under `requestId`.
3. **Retire** an entry on `serverRequest/resolved`, `turn/completed`, or a
   status without a waiting flag. Detach (`thread/unsubscribe`) once the
   thread has no entries.

Every entry change triggers `syncSessions('codex-desktop')`.

## Reconnect and daemon restart

The boundary is the sweep. A dropped socket does not clear any entries. They
are marked stale and still projected, so an unanswered prompt never falls back
to the rollout's `running`. The retry timer reconnects with backoff (1 s,
doubling, capped at 60 s). After a connect, the observer attaches to each
Codex work session whose rollout shows an open turn. Step 1 then detaches the
threads that are not waiting. When the sweep ends, replayed prompts replace
the stale entries and the other stale entries are dropped. A stale entry also
drops when the rollout records that the turn ended.

A daemon restart is a fresh connect with no entries. The #12294 dedupe matches
the rendered text, options and source session, so a replayed prompt reuses
its open card.

## One live status decision

`codexLivePrompt(base, entry)` is a pure function. It overrides a status with
`needs_you` and the `turnQuestion` when an entry exists. Both read paths call
it, so sync and Neo see the same state:

- `sessions()` applies it to `codexStatus` for each thread before the
  session-sync pipeline saves the rows.
- `runCodexStatus` applies it as one step after the #12299 rollout question.
  The `status` wrapper applies the compaction `running` override first, so a
  live prompt wins. Compaction runs only on idle threads.

The socket, subscriptions and sync scheduling stay at the edges of these
pipelines ([ADR 0004](../adr/0004-superpipe-pipelines.md)).

| Method | `turnQuestion.text` | `actions` |
| --- | --- | --- |
| `requestUserInput` | each `question` (`header` only when `isSecret`) | option `label`s for one question |
| `commandExecution` | `Approve command: <command>` plus `reason` | `[]` |
| `fileChange` | `Approve file changes` plus `reason` | `[]` |
| `permissions` | `Approve permissions` plus `reason` | `[]` |
| `elicitation` | its message, or `<serverName> needs input` | `[]` |

`id` is `codex:<threadId>:<requestId>`. `waitingFor` is `text` cut to 200
characters.

## How the answer flows back

Only in Codex, as in #12294. A Codex prompt takes the first client response,
so a daemon answer would race Desktop without a handler or admission gate. The
card closes when the entry retires and the next sync drops `turnQuestion`.

## Transport fix

`connectCodexAppServer` looks up every numeric `id` in its pending-call map.
Server requests use integer ids, so a prompt can resolve one of the daemon's
own calls with `undefined`. Messages that have both `method` and `id` go to a
request listener instead, never to the pending map.

Tests: a fake socket for status edges, attach without replay, replay,
resolve, a drop with stale entries kept and then reconciled, selection close,
an `isBlocking: false` request, and the id collision.
