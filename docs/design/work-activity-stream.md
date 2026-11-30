# Work activity stream

Status: proposed. Nothing here is built yet.

A paired client should learn the moment a work item changes state, or a message
passes between Neo and a worker, without polling `work.find`. This design adds
one ordered, resumable stream for that. It reuses the tables that already hold
each fact, the existing WebSocket hub and the existing pairing check.

## What exists today

Paths are under `packages/daemon/src` unless they name another package.

### Where work state changes, and how the daemon learns it

| Backend                      | Where the change happens            | How the daemon learns it today                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| HyperNeo sessions            | The daemon's own agent loop         | Push. `sessions.processing_state` and `status` are written by the daemon (`storage/schema/index.ts:159`); clients see `state.session` events and live queries (`lib/operations/client-event-schemas.ts:39`, `storage/live-query.ts:196`). Not in `work_sessions`.                                                                                                                                                                          |
| Claude Code (CLI)            | The CLI process and its transcript  | Poll. `sessions()` (`lib/drivers/claude-code-adapter.ts:499`) runs in `work-session-sync` every 60 s (`lib/drivers/work-session-sync.ts:14`). Turns come from the transcript feed, also every 60 s (`lib/drivers/claude-feed.ts:29`).                                                                                                                                                                                                      |
| Claude Desktop               | The Desktop app                     | Poll, as above (`lib/drivers/claude-desktop-adapter.ts:1859`). Push only when the Desktop mods bridge is enabled (`HYPERNEO_CLAUDE_DESKTOP_MODS=1`, `lib/drivers/claude-desktop-mods-driver.ts:9`): each exchange calls listeners and `onExchange` (`lib/drivers/claude-desktop-mods-runtime.ts:81-86`). Replies through the Claude inbox are pushed too (`lib/drivers/claude-inbox-driver.ts`, wired at `lib/rpc-handlers/index.ts:439`). |
| Codex Desktop                | The Codex app and its rollout files | Poll. `sessions()` (`lib/drivers/codex-desktop-adapter.ts:1715`) every 60 s; rollout feed every 60 s (`lib/drivers/codex-feed.ts:24`). App-server notifications exist but are only listened to during a compaction (`lib/drivers/codex-app-server.ts:83`).                                                                                                                                                                                 |
| Copilot, Antigravity, Cursor | Their apps or CLIs                  | Only when someone calls `work.find`/`work.status`. They have no `sessions()`, so `work-session-sync` skips them. Notifications are read only while a start or history read is in flight (`antigravity-start.ts:179`, `cursor-start.ts:181`).                                                                                                                                                                                               |
| Space workers                | The Space runtime                   | Push inside Space (task live queries in `lib/live-query/registry.ts`), not as work items.                                                                                                                                                                                                                                                                                                                                                  |

The one cross-backend record of state is the `work_sessions` table (`adapter, id,
name, status, last_activity_at, updated_at`). `work-session-sync` writes it, and the
write changes a row only when name, status or activity changed
(`storage/repositories/work-session-repository.ts:19-34`). It already calls
`notifyChange('work_sessions')` when something changed. Nobody listens for that
outside the Neo todo reads (`storage/repositories/neo-todo-session-repository.ts:706`).
`waitingFor` and `busy` are computed per `work.status` call and stored nowhere.

### Where messages travel

| Path                                                                                          | Where it is recorded                                                                                                                                                           | Push?                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Neo → worker, `work.send` / `work.queue` (`lib/drivers/work-operations.ts:1531`, `:1647`)     | `work_delivery_inputs`, only when the caller is Neo (`work-operations.ts:517-531`)                                                                                             | No change event: the repository never calls `notifyChange` (`storage/repositories/work-delivery-input-repository.ts`). Other writers: `worker-input-worker.ts`, `work-turn-todo-worker.ts`. |
| Worker → Neo, `hyperneo send --kind …` → `message.send` (`lib/messaging/message-send.ts:516`) | `neo_session_messages` with a `sequence` primary key (`storage/schema/m411-neo-session-messages.ts`), via the `sessionSent` observer (`lib/operations/database-catalog.ts:82`) | `notifyChange('neo_session_messages')`. The report kind (`done`, `blocked`, …) rides only on the transient mailbox job (`lib/mailbox/entry.ts:33`) and is not stored.                       |
| Neo ↔ topic holder (分身), and any session ↔ Neo                                              | Same `message.send` path and table                                                                                                                                             | Same.                                                                                                                                                                                       |
| Worker ↔ worker, session ↔ session not involving Neo                                          | Not recorded: `planNeoSessionMessage` drops them (`lib/neo/session-messages.ts:11`)                                                                                            | Only the mailbox job.                                                                                                                                                                       |
| Space agent ↔ agent, `task.message.send` (`lib/messaging/task-message-send.ts:201`)           | The recipient session's own messages                                                                                                                                           | Space live queries.                                                                                                                                                                         |

All session-to-session delivery goes through the mailbox job queue
(`lib/mailbox/handoff.ts:128`). Job rows are a delivery queue, not a log.

### Auth today

`/ws` refuses any connection without a paired device credential
(`app.ts:1499-1505`, `lib/pairing/upgrade-auth.ts:74`). Agent devices are refused
except for agent reads. Once connected, every RPC still runs as the local human
(`lib/operations/rpc-adapter.ts:33`); per-kind principals are a later slice of
[daemon security](daemon-security.md).

## Design

### One read operation, one event

- **`work.activity.read {cursor?, limit}`** returns `{events, cursor}`: every
  event after `cursor`, oldest first. With no cursor it returns the current
  state of every open work item and no messages, plus a cursor for "now".
- **`work.activity`** client event, sent on a `work.activity` hub channel that
  a client joins with the existing `joinChannel` (`packages/shared/src/message-hub/router.ts:304`).
  Its payload is the same `{events, cursor}` plus `from`, the cursor it
  continues. A client whose cursor equals `from` applies it; any other client
  calls `work.activity.read` with its own cursor. A reconnect is the same call.

Both run in one superpipe pipeline per path (ADR 0004): `work.activity.read`
(pure read over the source tables) and `work.activity.publish` (triggered by
table change notifications; reads since the last published cursor and emits).

### Events

Each event is `{kind, at, ref: WorkRef, …}`. Nothing is copied into a new table:
each event is read from the row that already holds its fact.

| Kind           | Payload beyond `kind, at, ref`                                                                                                                 | Source row                                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `work.state`   | `status`, `title`, `lastActivityAt`, `worker?: WorkerIdentity`                                                                                 | `work_sessions` (external adapters); `sessions` for HyperNeo, mapped with `hyperneoWorkStatus` (`lib/drivers/hyperneo-adapter.ts:226`) |
| `work.message` | `from`, `to` (session ids or `WorkRef`), `fromName`, `toName`, `kind?` (`done`, `blocked`, `question`, `failed`), `text` cut to 280 characters | `neo_session_messages` (worker → Neo); `work_delivery_inputs` (Neo → worker)                                                           |

There are no separate `created`, `waiting` or `ended` kinds. They are
`work.state` transitions: the first event for a ref is its creation, `needs_you`
is waiting, `done`/`failed`/`stopped` or `archived` is the end. A client that
wants the waiting text or the full message calls `work.status` / `work.read`
for that ref. `Place` is left out of events; it is stable per ref and comes
with the first `work.find` or `work.status`.

### Ordering and the resume cursor

The cursor is an opaque string holding one position per source:

- `work_sessions`: a new `change_seq INTEGER` column, set to `MAX(change_seq)+1`
  by the existing conditional upsert, so a re-saved unchanged row keeps its
  number. This is a version stamp on the row that already holds the fact, not
  a second copy.
- `sessions` (HyperNeo): no position. `processing_state` changes do not bump
  `last_active_at` (`storage/repositories/session-repository.ts:298`, `:480`),
  so a time cursor would miss them. Every resume returns the current state of
  each open HyperNeo work item instead; that is tens of rows, not a log. Live
  changes are published from the same session state write that sends
  `state.session` today.
- `neo_session_messages`: its existing `sequence`.
- `work_delivery_inputs`: its implicit `rowid` (the table has no `WITHOUT ROWID`).

Within a source events are ordered by that position; across sources the read
merges by `at`. State is resumed as the latest state, not every transition: a
client offline for an hour gets one `work.state` per changed ref. Messages are
resumed in full. The report kind becomes a nullable `report_kind` column on
`neo_session_messages`, written by the same insert, because today it is stored
nowhere.

### Detecting changes for backends that cannot push

The daemon detects a change once, in `work-session-sync`, and the stream picks it
up from the `work_sessions` change notification. Clients never poll. To cut
latency without adding scanners, the sync gains a "run now for one adapter"
trigger, debounced to one run per adapter per second:

| Adapter                                  | Trigger                                                                                                                      | Expected latency                                                                                                 | Added cost                                                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| HyperNeo                                 | Its own state write                                                                                                          | under 1 s                                                                                                        | none                                                                     |
| Claude Desktop, mods on                  | `onExchange` already fires per exchange                                                                                      | about 1 s                                                                                                        | one Desktop `sessions()` scan per exchange burst                         |
| Claude Desktop and Claude Code, mods off | `fs.watch` (FSEvents) on `~/.claude/sessions` registrations, plus each `work.start`/`send`/`stop`/`archive` this daemon runs | 1–2 s for registration changes and own verbs; up to 60 s for a turn that ends with no file change in that folder | one watcher; one scan per burst (a process list plus registration reads) |
| Codex Desktop                            | Codex app-server `turn/started` and `turn/completed` notifications while the bridge is connected, plus own verbs             | about 1 s; 60 s when no app-server is connected                                                                  | a notification listener on the existing connection                       |
| Copilot, Antigravity, Cursor             | Add `sessions()` to each adapter (one slice each), then own verbs                                                            | 60 s, under 2 s for own verbs                                                                                    | one cheap list per adapter per minute                                    |
| Space                                    | Out of scope here; Space keeps its own live queries                                                                          | —                                                                                                                | —                                                                        |

The 60 s sync stays as the backstop for every adapter. Transcript feeds keep
their own 60 s schedule; they hold turns, which this stream does not carry.

### Auth

No new trust path. The stream is reachable only over `/ws`, which already
requires a paired device (`app.ts:1499`). `work.activity.read` is an ordinary
operation in the catalog, so it gets the caller identity and any principal
gate the operation door applies. When per-kind principals land, the stream is
on the human and relay read lists; agent devices and peer daemons do not get
it. Message text is cut to 280 characters, and full reads keep using
`work.read` with its own checks.

### Not in this design

- Worker ↔ worker messages that skip Neo, and Space agent messages. They are not
  recorded anywhere today; recording them is a separate decision.
- Turn content and tool calls. Clients read those with `work.turns`.
- Remote daemons' work. A client pairs with each daemon it wants to follow.

## Where it lives

`bun run system-map map` places this in the `drivers` component (`work.find`,
`work.status`) and `messaging` (`message.send`). `system-map impact` on the files
below reports one outside importer each for `work-session-repository.ts` and
`work-session-sync.ts`, the Neo todo reads of `work_sessions`, and the other
readers and writers of `work_delivery_inputs` (`neo-todo-move-worker.ts`,
`worker-input-worker.ts`, `work-turn-todo-worker.ts`).
None of those reads change shape.

- `storage/repositories/work-session-repository.ts`, a migration for `change_seq`
- `storage/repositories/work-delivery-input-repository.ts` and the two other writers: `notifyChange`
- `storage/repositories/neo-session-message-repository.ts`, a migration for `report_kind`
- new `lib/drivers/work-activity.ts`: the two pipelines and the operation
- `lib/drivers/work-session-sync.ts`: the per-adapter trigger
- `lib/operations/client-event-schemas.ts`: the `work.activity` event

## Slices, in build order

Each is about 100–200 production lines, from `dev`, tests riding along.

1. **Version `work_sessions` rows.** Migration adds `change_seq`; `saveSessions` stamps it on changed rows only. Pin test: unchanged rows keep their number.
2. **Store the report kind.** Migration adds `report_kind`; `planNeoSessionMessage` and the insert carry it from `message.send`.
3. **Announce delivery inputs.** `notifyChange('work_delivery_inputs')` from all three writers.
4. **`work.activity.read`.** The pure read pipeline over the four sources (HyperNeo as current state), the cursor codec and the 280-character cut. Registered, not yet published.
5. **`work.activity` event.** The publish pipeline on table changes, the event schema and the channel. Proof: an isolated daemon, a paired test client, a `message.send` and a synthetic `work_sessions` change arrive as events; a reconnect with an old cursor gets the gap.
6. **Run the sync now for one adapter.** The debounced trigger in `work-session-sync`, called from this daemon's own work verbs.
7. **Claude registrations watcher.** `fs.watch` on the registrations folder drives slice 6 for `claude-code` and `claude-desktop`; mods `onExchange` drives it too.
8. **Codex turn notifications.** The app-server listener drives slice 6 for `codex-desktop`.
9. **`sessions()` for Copilot**, then one slice each for **Antigravity** and **Cursor**, so they join the 60 s backstop.
