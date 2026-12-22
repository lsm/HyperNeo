# Work activity stream

Status: proposed. Nothing here is built yet.

A paired client should learn the moment a work item changes state, or a message
passes between Neo and a worker, without polling `work.find`. This design adds
one ordered, resumable stream for that. It reuses the tables that already hold
each fact, the existing WebSocket hub and the existing pairing check.

## What exists today

Paths are under `packages/daemon/src` unless they name another package.

### Where work state changes, and how the daemon learns it

| Backend             | Where the change happens             | How the daemon learns it today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HyperNeo sessions   | The daemon's own agent loop          | Push. `sessions.processing_state` and `status` are written by the daemon (`storage/schema/index.ts:159`); clients see `state.session` events and live queries (`lib/operations/client-event-schemas.ts:39`, `storage/live-query.ts:196`). Not in `work_sessions`.                                                                                                                                                                                                                                                                                                                                                       |
| Claude Code (CLI)   | The CLI process and its transcript   | Poll. `sessions()` (`lib/drivers/claude-code-adapter.ts:499`) runs in `work-session-sync` every 60 s (`lib/drivers/work-session-sync.ts:14`). Turns come from the transcript feed, also every 60 s (`lib/drivers/claude-feed.ts:29`).                                                                                                                                                                                                                                                                                                                                                                                   |
| Claude Desktop      | The Desktop app                      | Poll, as above (`lib/drivers/claude-desktop-adapter.ts:1859`). Push only when the Desktop mods bridge is enabled (`HYPERNEO_CLAUDE_DESKTOP_MODS=1`, `lib/drivers/claude-desktop-mods-driver.ts:9`): each exchange calls listeners and `onExchange` (`lib/drivers/claude-desktop-mods-runtime.ts:81-86`). Replies through the Claude inbox are pushed too (`lib/drivers/claude-inbox-driver.ts`, wired at `lib/rpc-handlers/index.ts:439`).                                                                                                                                                                              |
| Codex Desktop       | The Codex app and its rollout files  | Poll. `sessions()` (`lib/drivers/codex-desktop-adapter.ts:1715`) every 60 s; rollout feed every 60 s (`lib/drivers/codex-feed.ts:24`). App-server notifications exist but are only listened to during a compaction (`lib/drivers/codex-app-server.ts:83`).                                                                                                                                                                                                                                                                                                                                                              |
| Cursor, Antigravity | Their CLIs over ACP                  | Turns this daemon starts: known the moment they end. The daemon holds the ACP process and sets `done` or `failed` when `session/prompt` returns (`finish` in `lib/drivers/acp-turns.ts`, `lib/drivers/antigravity-start.ts:280`). That state lives only in memory, for the last 100 turns (`RETAINED_TURNS`), and is gone after a restart (`sessions` in `acp-turns.ts`, `antigravity-start.ts:525-531`). Other sessions: never; discovery always says `done` and does not report live state (`antigravity-adapter.ts:153-154`, `cursor-discovery.ts:123-124`, `cursor-desktop-discovery.ts:57-60`).                        |
| Copilot             | The CLI, the SDK and the Desktop app | Workers this daemon starts: push, from the SDK session event stream (`lib/drivers/copilot-worker.ts:272-300`); the snapshot is also saved to a record file, so the worker can be reopened after a restart (`lib/drivers/copilot-adapter.ts:60-87`). Copilot Desktop: only when asked, from the `running`, `interrupted` and `archived` flags in its local database (`lib/drivers/copilot-desktop-adapter.ts:20`, `:55-62`). Other CLI sessions: guessed, `running` if updated in the last 2 minutes (`lib/drivers/copilot-discovery.ts:13`, `:180`). None of them have `sessions()`, so `work-session-sync` skips them. |
| Space workers       | The Space runtime                    | Push inside Space (task live queries in `lib/live-query/registry.ts`), not as work items.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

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
  event after `cursor`, in the merge order below. With no cursor it returns a
  snapshot of every work item's current state (see **Snapshot**).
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

| Kind           | Payload beyond `kind, at, ref`                                                                                                                 | Source row                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `work.state`   | `status`, `archived`, `title`, `lastActivityAt`, `worker?: WorkerIdentity`                                                                     | `work_sessions`, for every adapter including HyperNeo                                                  |
| `work.message` | `from`, `to` (session ids or `WorkRef`), `fromName`, `toName`, `kind?` (`done`, `blocked`, `question`, `failed`), `queued?: true`, `undelivered?: true`, `text` cut to 280 characters | `neo_session_messages` (worker → Neo); `work_delivery_inputs` with a published outcome (Neo → worker) |

There are no separate `created`, `waiting` or `ended` kinds. They are
`work.state` transitions: the first event for a ref is its creation, `needs_you`
is waiting, `done`/`failed`/`stopped` or `archived: true` is the end. A client
that wants the waiting text or the full message calls `work.status` /
`work.read` for that ref. `Place` is left out of events; it is stable per ref
and comes with the first `work.find` or `work.status`.

### One state source: `work_sessions`

`work_sessions` is already the one cross-backend record of work state. Two
changes make it complete enough to resume from:

- **HyperNeo joins it.** The HyperNeo adapter gets a `sessions()` that maps
  each session with `hyperneoWorkStatus` (`lib/drivers/hyperneo-adapter.ts:226`),
  which already turns `archived` and `ended` into `stopped`. HyperNeo writes
  its row from the same session state write that sends `state.session` today,
  and the 60 s sync covers it too. A time cursor on `sessions` would not work:
  `processing_state` changes do not bump `last_active_at`
  (`storage/repositories/session-repository.ts:298`, `:480`).
- **Terminal state is stored.** `WorkSessionFact` (`lib/drivers/types.ts:387`)
  and the table gain `archived`, so archiving or ending a work item is a row
  change like any other and gets a position.

### Message delivery outcomes

Neo → worker messages come from `work_delivery_inputs`, but that row is
written before the send (`acceptWorkInput`, `lib/drivers/work-operations.ts:517-531`)
and its outcome after it, failures included (`recordWorkOutcome`, `:546-559`).
The initial outcome is written once (`WHERE outcome IS NULL`,
`storage/repositories/work-delivery-input-repository.ts:61-72`) and holds the
resolved `ref` for a start (`readDriverOutcome`, `lib/neo/driver-work.ts:203-228`).
So:

- the row gets its position when the outcome is written, not when it is
  inserted;
- a successful outcome with a `ref` is a `work.message`, carrying that `ref` and
  `queued: true` when the worker queued it;
- an initial failure or unanswered send keeps a null position and is never
  published;
- when HyperNeo removes a previously queued Codex message from a stopped
  thread's queue, it replaces the queued outcome and stamps a new position.
  The stream publishes the message again with `undelivered: true`.

Worker → Neo messages are recorded only after the mailbox accepted them
(`reportSessionSend` runs on `receipt.kind === 'accepted'`,
`lib/messaging/message-send.ts:234`), so their `sequence` is already safe.

### Ordering and the resume cursor

The cursor is an opaque string holding one position per source. Every
position is a version stamp on the row that already holds the fact, not a
second copy:

- `work_sessions.change_seq`: a new unique indexed column. `saveSessions`
  writes many rows in one `INSERT … SELECT … FROM json_each … ON CONFLICT`
  statement (`storage/repositories/work-session-repository.ts:19-32`), so a
  single `MAX(change_seq)+1` could give every row of a sync the same number.
  Instead the write reads `MAX(change_seq)` once in its transaction and sets
  each changed row to that base plus its `json_each.key + 1`. Every row gets
  its own number; skipped numbers from unchanged rows are harmless. The
  existing `WHERE` on the upsert leaves an unchanged row's number alone.
- `neo_session_messages.sequence`: already there.
- `work_delivery_inputs.change_seq`: a new unique indexed column set to
  `MAX(change_seq)+1` when a successful outcome is written or a published
  queued outcome is replaced as undelivered. The write updates one row
  (`WHERE id = ?`).

Because each position belongs to exactly one row, "every event after the
cursor" can never skip a row that shares a position with the last one
emitted.

Each position is computed inside the statement that writes the row. SQLite
lets one write transaction run at a time across all of the daemon's
connections, and it commits before the next one starts, so a position becomes
visible only after every lower one. No code deletes rows from these three
tables, so a saved position stays valid.

**Merge.** The read pulls up to `limit` rows from each source, each in position
order, and merges them as a k-way merge: at each step it takes the head with
the smallest `at`, breaking ties by source name. Only heads are compared, so
the events taken from each source are always a prefix of that source in
position order, whatever the timestamps say. It stops after `limit` events.
The returned cursor advances each source to the last event emitted from it,
and leaves sources with nothing emitted where they were. The same rows always
give the same page. `at` only interleaves sources for display; nothing relies
on clocks being monotonic.

**Snapshot.** A read with no cursor first takes a baseline cursor: the current
maximum position of every source. It then returns every `work_sessions` row as
`work.state`, paged by `(adapter, id)`, with `snapshot: true` and that same
baseline on every page. After the last page the client resumes from the
baseline, not from anything later. A row that changed or appeared while the
pages were read has a position above the baseline, so the resume replays it;
`work.state` carries the whole latest state, so a row seen twice just
overwrites itself. A client replaces its whole list with a snapshot. It needs
one only on first connect or when it lost its cursor; positions never expire,
so any saved cursor resumes.

State is resumed as the latest state, not every transition: a client offline
for an hour gets one `work.state` per changed ref, including the ones that
ended. Messages are resumed in full. The report kind becomes a nullable
`report_kind` column on `neo_session_messages`, written by the same insert,
because today it rides only on the transient mailbox job
(`lib/mailbox/entry.ts:33`).

### Detecting changes for backends that cannot push

The daemon detects a change once, in `work-session-sync`, and the stream picks it
up from the `work_sessions` change notification. Clients never poll. To cut
latency without adding scanners, the sync gains a "run now for one adapter"
trigger, debounced to one run per adapter per second:

| Adapter                                           | Trigger                                                                                                                                                   | Expected latency                                                                                                 | Added cost                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| HyperNeo                                          | Its own state write (slice 2)                                                                                                                             | under 1 s                                                                                                        | none                                                                     |
| Claude Desktop, mods on                           | `onExchange` already fires per exchange                                                                                                                   | about 1 s                                                                                                        | one Desktop `sessions()` scan per exchange burst                         |
| Claude Desktop and Claude Code, mods off          | `fs.watch` (FSEvents) on `~/.claude/sessions` registrations, plus each `work.start`/`send`/`stop`/`archive` this daemon runs                              | 1–2 s for registration changes and own verbs; up to 60 s for a turn that ends with no file change in that folder | one watcher; one scan per burst (a process list plus registration reads) |
| Codex Desktop                                     | Codex app-server `turn/started` and `turn/completed` notifications while the bridge is connected, plus own verbs                                          | about 1 s; 60 s when no app-server is connected                                                                  | a notification listener on the existing connection                       |
| Cursor, Antigravity, Copilot (own turns)          | The adapter writes its `work_sessions` row itself when its in-memory turn state changes: at turn start, in `finish`, and on each Copilot SDK state change | under 1 s                                                                                                        | one row write per state change                                           |
| Copilot Desktop (other sessions)                  | Add `sessions()` reading the same Desktop flags, so it joins the 60 s sync                                                                                | 60 s, under 2 s for own verbs                                                                                    | one local read per minute                                                |
| Cursor, Antigravity, Copilot CLI (other sessions) | None. They report no live state, so there is nothing true to stream; they stay visible through `work.find`                                                | —                                                                                                                | —                                                                        |
| Space                                             | Out of scope here; Space keeps its own live queries                                                                                                       | —                                                                                                                | —                                                                        |

Turns the daemon itself drives through a process it holds (Cursor and
Antigravity over ACP, Copilot workers over the SDK) need no detection at all:
the adapter already sets the state in memory, so it writes the row at that
moment. Because the row is in the table, the last state also survives a
restart, which the in-memory state does not. A row the daemon wrote as
`running` and can no longer observe after a restart (the ACP pipe is gone,
so `status` already answers `not_found`) is rewritten as `stopped` at startup.

The 60 s sync stays as the backstop for every adapter that has `sessions()`. Transcript feeds keep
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
None of those reads change shape. `lib/drivers/types.ts` has 140 importers
and `hyperneo-adapter.ts` 15; an optional `archived` field and an added
`sessions()` leave them as they are.

- `storage/repositories/work-session-repository.ts`, a migration for `change_seq` and `archived`
- `lib/drivers/types.ts` (`WorkSessionFact.archived`) and `lib/drivers/hyperneo-adapter.ts` (`sessions()`)
- `storage/repositories/work-delivery-input-repository.ts`, a migration for `change_seq` on the outcome write
- `storage/repositories/neo-session-message-repository.ts`, a migration for `report_kind`
- new `lib/drivers/work-activity.ts`: the two pipelines and the operation
- `lib/drivers/work-session-sync.ts`: the per-adapter trigger
- `lib/drivers/acp-turns.ts` (Cursor), `lib/drivers/antigravity-start.ts`, `lib/drivers/copilot-adapter.ts`: owned turns write their row
- `lib/drivers/copilot-desktop-adapter.ts`: `sessions()`
- `lib/operations/client-event-schemas.ts`: the `work.activity` event

## Slices, in build order

Each is about 100–200 production lines, from `dev`, tests riding along.

1. **Version `work_sessions` rows.** Migration adds `change_seq` and `archived`; `saveSessions` stamps changed rows only; adapters report `archived`. Pin test: unchanged rows keep their number.
2. **HyperNeo in `work_sessions`.** `sessions()` on the HyperNeo adapter, written from its own state write and the 60 s sync.
3. **Version delivered inputs.** Migration adds `change_seq` to `work_delivery_inputs`; the outcome write stamps it for successful outcomes and calls `notifyChange`.
4. **Store the report kind.** Migration adds `report_kind`; `planNeoSessionMessage` and the insert carry it from `message.send`.
5. **`work.activity.read`.** The pure read pipeline: the snapshot with its baseline cursor, the k-way merge, the cursor codec and the 280-character cut. Tests cover a source whose `at` runs backwards, ties, and a page that ends mid-source. Registered, not yet published.
6. **`work.activity` event.** The publish pipeline on table changes, the event schema and the channel. Proof: an isolated daemon, a paired test client, a `message.send`, a failed and a successful `work.send`, and an archive arrive as the right events; a row changed between snapshot pages is replayed after the last page; a reconnect with an old cursor gets the gap, including the archive.
7. **Run the sync now for one adapter.** The debounced trigger in `work-session-sync`, called from this daemon's own work verbs.
8. **Claude registrations watcher.** `fs.watch` on the registrations folder drives slice 7 for `claude-code` and `claude-desktop`; mods `onExchange` drives it too.
9. **Codex turn notifications.** The app-server listener drives slice 7 for `codex-desktop`.
10. **Owned turns write their own row.** Cursor and Antigravity write `work_sessions` at turn start and in `finish`; the startup step rewrites their orphaned `running` rows as `stopped`.
11. **Copilot.** SDK workers write their row on each state change; Copilot Desktop gets `sessions()` from its flags.
