# Desktop, goal and schedule changes on the activity stream

The goal parts below no longer apply: a goal is now a matter, so its changes arrive with `neo.changed`.

Status: proposed.

The [work activity stream](work-activity-stream.md) already tells paired clients
when work state changes or a message passes between Neo and a worker. Clients
still poll three other things: worker desktop-control status every 5 or 30 s,
goals every 30 s, and schedules every 30 s. This design adds those three kinds
of change to the same stream and the same cursor, so a client reads a view
once and then re-reads it only when it changed, including changes it missed
while disconnected.

## What exists today

Paths are under `packages/daemon/src` unless they name another package.

- **Desktop status** is not stored anywhere. `desktop.status` derives it per
  call from the opted-in todo rows, the driver record files under
  `desktop/workers/<worker>/`, a liveness check of the recorded driver process
  and a connect to the desktop app's control socket
  (`lib/desktop/status-operation.ts:33`). The desktop app writes the driver
  record and does not remove it when the driver exits, so a driver exit is
  only seen by the next check.
- **Goal state** spans `neo_goals`, `goal_rounds`, `goal_steps`,
  `goal_questions` and `goal_events`. Most writes go through
  `appendGoalEvent` or `queueGoalPlace`
  (`storage/repositories/goal-round-worker.ts:59`, `:67`); a few round and step
  updates call neither (`goal-round-worker.ts:298`, `:334`;
  `goal-step-worker.ts:112`, `:132`, `:136`). Only `neo_goals` sends a table
  change notification. `goal_journal` has no writer on `dev`; it is read only.
- **Schedules** live in `session_schedules`, written only by
  `SessionScheduleRepository` (`storage/repositories/session-schedule-repository.ts`).
  Deleting a schedule deletes its row (`:342`). No write sends a change
  notification.
- **The stream** merges three sources by a per-source position and pages a
  snapshot with a baseline cursor (`lib/drivers/work-activity.ts`,
  `storage/repositories/work-activity-read.ts`). The publish loop runs on table
  change notifications for its source tables.

## Design

### One new source: change marks

A new table holds one row per changed thing:

```sql
CREATE TABLE activity_marks (
  kind TEXT NOT NULL CHECK(kind IN ('desktop', 'goal', 'schedule')),
  key TEXT NOT NULL,
  owner TEXT,
  change_seq INTEGER NOT NULL UNIQUE,
  at INTEGER NOT NULL,
  PRIMARY KEY(kind, key)
);
```

`key` is the worker, goal id or schedule id. `owner` is what a view filters
by: the schedule's target `WorkRef` as JSON, null for goals and desktop. A write upserts the row with `change_seq = MAX(change_seq) + 1`,
the same single-row stamp the stream already uses for
`work_delivery_inputs`. Rows are never deleted.

A mark holds no domain fact, only "this changed at this position". It is a
table of its own, not a column on the source rows, for three reasons: a
deleted schedule has no row left to stamp, one goal's state spans five
tables, and desktop status has no row at all.

### Events

`work.activity.read` and the `work.activity` event gain a fourth source,
`marks`, merged like the others. Each mark becomes one event:

| Kind               | Payload beyond `kind, at`       | Client re-reads                                              |
| ------------------ | ------------------------------- | ------------------------------------------------------------ |
| `desktop.changed`  | `worker`                        | `desktop.status {worker}`                                    |
| `goal.changed`     | `goalId`                        | every shown goal list; `goal.state.get` if that goal is open |
| `schedule.changed` | `scheduleId`, `target: WorkRef` | `schedule.session.list` for that target                      |

A goal list includes goals owned by the session's direct children
(`session-goal-repository.ts:76`), and a session's parent can change, so a
goal event carries no owner to filter by. Every shown goal list re-reads on any
`goal.changed`; lists are small and re-reads coalesce (see Clients).

Events carry ids only. Clients re-read through the existing operations, so
every read keeps its own policy and shape, and no payload is duplicated.
Several changes to one thing between two reads collapse into one mark, so a
client offline for an hour gets one event per changed thing.

### Cursor and catch-up

Mark events travel in a new `marks` array beside `events` on the page, and
`work.activity.read` returns them only when the input sets `marks: true`.
Clients built before this change decode `events` only and never see a new
kind, so the daemon can ship first and each client switches on its own.

With `marks: true`, `limit` counts events and marks together, and the page
sets `more: true` when either source has rows left. A follower that asked for
marks keeps reading while `more` is set, including pages with only marks; it
no longer infers a full page from `events.length`. The publish loop emits a
page when either array is non-empty and continues while `more` is set
(today it checks `page.events.length`, `lib/drivers/work-activity.ts:257`,
`:286`).

An older daemon strips the unknown `marks` input (the input schema is not
strict, `work-activity.ts:52`) and replies without a `marks` array. A daemon
with marks also lists `markKinds`, the kinds whose writers it has; each writer
step adds its own kind, so a daemon built between steps lists only what it
emits. A client keeps a view's timer unless the view's kind is in
`markKinds`; a missing list counts as empty. It decides again on each
connect, so a client that moves between daemons uses timers only where the
daemon lacks that kind.

The cursor gains a `marks` position. A cursor written before this change has
none and decodes as `marks: 0`, which replays each mark once; that is at most
one event per worker, goal and schedule.

A snapshot read (no cursor) adds the current maximum mark position to its
baseline and returns no mark rows. A client starts by reading the snapshot for
its cursor, then reads the views it shows, then applies events from the
cursor. A change between the baseline and the view read is replayed and causes
one extra re-read, which is harmless. A reconnect resumes from the saved
cursor like any other `work.activity.read`.

### Who writes marks

Each mark is written in the same transaction as the change it reports, except
desktop, which has no transaction. The publish loop adds `activity_marks` to
the tables it listens to; each marking path calls
`notifyChange('activity_marks')` after its commit.

- **Schedules.** Every write method of `SessionScheduleRepository` that changes
  or deletes a `session_schedules` row upserts the schedule's mark with its
  target. Run and wake rows are not marked; the list does not show them.
- **Goals.** `appendGoalEvent` and `queueGoalPlace` mark the goal, and so do the
  goal writes that call neither: the round insert in `place`, `link`, the
  step handoff, sink and note updates, and every applied `saveStatus` (it adds
  an event only when the step has an outcome). Every `SessionRepository` write
  to `sessions.parent_id` marks the goals owned by the sessions it re-parents,
  and `deleteSession` marks each goal it deletes, so parents' lists refresh.
- **Desktop.** A daemon-side watch recomputes `desktop.status` for all workers
  and compares it with the last result it kept in memory over the union of both
  worker sets. A worker missing from the new result counts as `off`, so the
  last todo ending still marks its worker. It marks each worker whose
  `{state, todo}` differs. It runs on a change to `neo_todos`, `neo_matters`
  or `neo_todo_sessions`; on a timer, every 5 s while any worker's last state
  is not `off` and every 30 s otherwise; and, as a fast path, on `fs.watch`
  events from `desktop/workers/` and each worker directory under it, re-armed
  whenever a run sees a directory appear or be replaced. The watch is only a
  shortcut: the timer alone is enough to see every file change, a driver
  process exit and the app going away, so a missed or unsupported watch event
  delays a mark by at most 30 s. It replaces one 5 s poll per open view with
  one timer per daemon. After
  a restart the first run marks every listed worker once.

### Auth

No new trust path. Mark events reveal ids and owners, which every
paired client of this daemon can already list. The re-reads keep their own
policies; `desktop.status` stays `human_only`.

### Not in this design

- The goal journal. It has no writer, so the iOS app keeps its journal read on
  load and drops only the 30 s repeat.
- Question cards inside a goal. They already change with `neo.changed`; the web
  goal detail re-reads them on that event instead of on its timer.
- Schedule run history. It is read on demand.

## Client views to switch

| Client | View                                  | Today                              | After                                                    |
| ------ | ------------------------------------- | ---------------------------------- | -------------------------------------------------------- |
| Web    | Session chat desktop controls         | `desktop.status` every 5 or 30 s   | read on mount and on `desktop.changed` for its worker    |
| Web    | Neo settings drawer desktop controls  | `desktop.status` every 5 or 30 s   | read on mount and on any `desktop.changed`               |
| Web    | Neo Work → Goals and the goal detail  | list, state and cards every 30 s   | list and state on `goal.changed`; cards on `neo.changed` |
| Web    | Neo Work → Scheduled                  | `schedule.session.list` every 30 s | read on `schedule.changed` for the Neo session           |
| Web    | Session → Schedules side panel        | `schedule.session.list` every 30 s | read on `schedule.changed` for that session              |
| iOS    | Work sheet → Goals and Scheduled      | full agenda every 30 s             | agenda on load; per-kind re-read on the matching event   |
| iOS    | Wide Work panel → Goals and Scheduled | full agenda every 30 s             | same as the Work sheet                                   |

Both web desktop views and both web schedule views share one component each
(`packages/web/src/components/DesktopControl.tsx`,
`packages/web/src/components/SessionSchedules.tsx`), so each switch is one
change.

### Clients

The web follows the stream in `packages/web/src/neo/worker-activity.ts`, but
only inside the Neo client (`neo/client.tsx:23`); session chat and its
schedule panel sit outside it. Its follow loop moves to an app-level store
that starts with the hub connection and keeps the cursor in memory.
`useWorkerActivity` and a new `useActivityRefresh(match, read)` both read from
it. The hook guarantees, for every view:

- **Register, then read.** The view's listener is in place before its first
  read, so a change after mount is never lost and one before mount is in the
  read.
- **Capability.** On each connect the store's first reply gives `markKinds`.
  Until it lists the view's kind, `useActivityRefresh` keeps the view's old
  timer.
- **Reconnect.** The store resumes from its cursor. Each replayed mark reaches
  its views. If the read returns a snapshot instead (cursor too old), every
  view re-reads once. Views without a cursor-backed source, such as goal
  cards on `neo.changed`, also re-read once on each reconnect.
- **Coalesce.** A matching event during an in-flight read sets one pending
  flag; when the read returns, one more read starts. Only the newest read's
  response is applied, so an older response never overwrites a later one.

iOS applies the same rules to its one agenda follower.

## Where it lives

`bun run system-map where` places the reads in `drivers` (`work.activity.read`),
`desktop` (`desktop.status`), `goals` (`goal.state.get`) and `scheduler`
(`schedule.session.list`). `system-map impact` reports nine outside importers of
`session-schedule-repository.ts` and eight of `goal-round-worker.ts`; marking
adds a statement to their writes and changes no read shape.

## Steps

Each step is one PR of about 100–200 production lines from `dev`, tests riding
along.

1. **Mark source on the stream.** Migration for `activity_marks`; the
   `markActivity` helper; the `marks` source in `work.activity.read` and the
   publish loop, including `more` and mark-only pages; the three event kinds;
   the cursor default; `markKinds` empty. No writers yet.
   Depends on nothing.
2. **Schedule writes mark.** Every changing `SessionScheduleRepository` write,
   including delete, upserts its mark and notifies; `markKinds` gains
   `schedule`. Depends on 1.
3. **Goal writes mark.** `appendGoalEvent`, `queueGoalPlace` and the other goal
   writes listed above upsert the goal's mark and notify; `markKinds` gains
   `goal`. Depends on 1.
4. **Desktop watch.** The daemon-side watch over todo tables, the 5 s / 30 s
   timer and the per-directory file watch; `markKinds` gains `desktop`.
   Depends on 1.
5. **Web activity store.** The follow loop moves to the app-level store with
   `marks: true`; `useWorkerActivity` reads from it; `useActivityRefresh`
   implements the rules above. Depends on 1.
6. **Web desktop controls.** `DesktopControl` drops its timer and re-reads on
   `desktop.changed`. Depends on 4 and 5.
7. **Web schedules.** `SessionSchedules` drops its timer and re-reads on
   `schedule.changed` for its session. Depends on 2 and 5.
8. **Web goals.** `NeoGoals` drops its timer, re-reads lists and the open
   goal's state on `goal.changed`, and cards on `neo.changed` and reconnect.
   Depends on 3 and 5.
9. **iOS agenda.** The Work agenda follows the stream with `marks: true`,
   drops its 30 s timer and the repeated journal reads (the read on load
   stays), and re-reads goals or schedules on their events under the same
   rules. Depends on 2 and 3.
