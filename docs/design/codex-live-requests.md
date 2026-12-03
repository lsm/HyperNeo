# Show live Codex prompts to Neo while a turn is blocked

A Codex turn can stop on a prompt from the app-server: a question
(`item/tool/requestUserInput`), an approval
(`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
`item/permissions/requestApproval`) or an MCP elicitation
(`mcpServer/elicitation/request`). These are JSON-RPC requests from the server
to its clients. They never reach the rollout journal, so the Codex Desktop
adapter keeps reporting `running` while the turn waits. The rollout fix for
completed `request_user_input_async` asks (#12299) does not cover them.

**Decision:** the daemon keeps one observer connection to the shared Codex
app-server. When a thread reports that it is waiting, the observer subscribes
to it, receives the pending request, and the adapter projects it as
`needs_you` with an `answerInApp` `turnQuestion`. The existing Copilot prompt
path (#12294) then wakes Neo, opens the relay card, holds the todo and retires
the card. The human answers in Codex. The daemon never answers these requests.

## What the app-server already gives us

- `thread/status/changed` goes to every connection. Its `active` status carries
  `activeFlags` with `waitingOnApproval` or `waitingOnUserInput`.
- Prompt requests go only to connections subscribed to the thread.
  `thread/resume` on a running thread subscribes the caller and replays its
  pending requests to it. This is upstream's own reconnect path.
- `serverRequest/resolved {threadId, requestId}` goes to subscribers when any
  client answers. An aborted turn instead ends with `turn/completed` and a
  status change without the waiting flag.
- Command approvals of kind `humanCommand` go only to connections that declare
  `requiredHumanApproval`. The observer does not declare it, so it never sees or
  answers those approvals. Those fall back to today's behavior.

## Observer lifecycle

One observer per daemon, not per session. It starts with the Codex Desktop
adapter, connects to the same app-server socket the adapter already uses, and
initializes with `experimentalApi: true` and nothing else.

1. On `thread/status/changed` with a waiting flag, for a thread the daemon
   already lists as a Codex work session, call `thread/resume {threadId}`.
2. Every server request for that thread with a method from the list above is
   stored in memory under `threadId` and `requestId`, then `syncSessions`
   runs for `codex-desktop`.
3. On `serverRequest/resolved`, `turn/completed`, or a status without a waiting
   flag, drop the thread's matching entries, run `syncSessions`, and call
   `thread/unsubscribe` once the thread has none left.

The observer holds no other subscriptions, so an idle Codex thread can still
unload on its own timeout.

## Reconnect and daemon restart

Pending prompts live only in memory. Nothing is written to the database, and
the relay card is the only durable record, as for Copilot.

- **Socket closes:** clear every entry, run `syncSessions` once, and reconnect
  with backoff (1 s, doubling, capped at 60 s). The setup host already recovers
  the socket when it is missing.
- **After a connect:** for each Codex work session whose rollout shows an open
  turn, call `thread/resume`. Replay puts back any prompt that is still
  pending, and step 3 retires the rest.
- **Daemon restart:** a restart is a fresh connect. The #12294 relay dedupe
  matches the same text, options and source session, so a replayed prompt
  reuses its open card instead of opening a second one.

## Projection

`describeCodexThread` reads the observer's oldest pending entry for the thread.
When one exists, it overrides the rollout status and the #12299 rollout
question:

| Method | `turnQuestion.text` | `actions` |
| --- | --- | --- |
| `item/tool/requestUserInput` | each `question`, one per line | option `label`s when there is one question |
| `item/commandExecution/requestApproval` | `Approve command: <command>` plus `reason` | `[]` |
| `item/fileChange/requestApproval` | `Approve file changes` plus `reason` | `[]` |
| `item/permissions/requestApproval` | `Approve permissions` plus `reason` | `[]` |
| `mcpServer/elicitation/request` | the elicitation message, or `<serverName> needs input` | `[]` |

`id` is `codex:<threadId>:<requestId>` and `at` is `startedAtMs` or the time
the request arrived. `waitingFor` is `text` cut to 200 characters, and
`answerInApp` is `true`. When a question has `isSecret`, only its `header`
appears in the text.

## How the answer flows back

Only in Codex. A Codex prompt accepts the first client response, so an answer
from the daemon would race Desktop and act on the human's machine without a
handler or admission gate. Neo relays the card. The human answers in Codex
Desktop and taps "I answered in the app". The card then closes either way when
`serverRequest/resolved` removes the entry and the next sync drops
`turnQuestion`. Answering from Neo is out of scope. It would need its own
design for authorization.

## Transport fix this depends on

`connectCodexAppServer` sends only messages without an `id` to listeners. It
also looks up every numeric `id` in the pending-call map, and server requests
use integer ids. A server request can therefore resolve one of the daemon's
own calls with `undefined`. The observer change routes any message that has
both `method` and `id` to a separate request listener and never to the pending
map.

## Scope

- Changed: `codex-app-server.ts` (request routing),
  a new `codex-live-requests.ts` (observer and in-memory entries),
  `codex-desktop-adapter.ts` (projection), and adapter wiring in
  `family-operations/drivers.ts`. No schema, prompt or Neo change. #12294 already
  handles `answerInApp` questions.
- Tests: a fake socket that emits status, replayed request and resolved
  messages; projection per method; reconnect clears and replays; a request id
  that collides with a pending call id.
- Not covered: `humanCommand` approvals, Codex CLI threads in other homes, and
  answering from Neo.
