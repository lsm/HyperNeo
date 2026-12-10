# Worker self-wake

Status: Design proposal; human approval is required before implementation.

A worker sometimes has to look at something on a clock, for example a support queue
every few minutes. The SDK's own cron tools exist only in Claude Agent SDK sessions,
live in memory, and the daemon cannot see them. OXAP sessions have none. Session
schedules already run for every engine: they live in the daemon database, survive
restarts and deliver through the session mailbox. Only Neo and the user can create
them today, and a reminder whose note does not change backs off after its first
delivery. This design lets a worker schedule its own wake-ups on that path.

## Source: `self_wake`

Register a `self_wake` source in the `SessionScheduler` constructor, next to
`reminder`. Its label, facts and message are the schedule's note, read with
`repo.getBySource('self_wake', id)` as `reminder` does; the label is what the
Schedules panel shows for the row. Its `dailyRunLimit` returns 1500, a backstop
above the 1440 runs a one-minute cadence makes in 24 h. At exactly 1440, the run
from 24 h ago can still sit inside the budget window, because its fire time is its
due time plus delivery latency, so a healthy one-minute schedule would hit the
limit about once a day. A source with a daily limit fires on every due time: the
unchanged-content skip and its back-off only apply when there is no limit. A due
time is still skipped while the session is busy or waiting on the human, so wakes
never pile up. The source does not set `alwaysFire`.

The source id is the caller's session id, not a fresh id per schedule. The daily
budget counts runs by source kind and source id, so the limit holds for the
whole session, and a session holds at most one `self_wake` schedule (see the create
gate below). Extra schedules cannot raise a worker's wake rate.

When the schedule reaches its limit, the existing budget path sends one notice and
skips due times until runs from the last 24 hours age out.

## Operations

Add three operations in `lib/scheduler/operations.ts` and their names in the shared
schedule operation names:

- `schedule.self.create { cadence, note }` creates the session's `self_wake`
  schedule.
- `schedule.self.list {}` lists it.
- `schedule.self.delete { scheduleId }` deletes it. Deleting is how a worker stops
  waking, or changes its cadence before creating a new one.

Rules, checked in the pipeline gates:

- The caller must be a started HyperNeo worker: `readTrustedWorkers` finds
  `{ adapter: 'hyperneo', id: caller.sessionId }` in `work_started_sessions` with
  kind `worker`. `work.start` records that row for every local start, including a
  desktop-control worker on a local model, and those are the workers whose brief
  carries the guidance below. The gate reads this row, not the caller role: such a
  worker resolves to `universal_read`, because `direct_task_worker` is only for
  Space direct-task attempts. Neo already has `schedule.session.*`. Other sessions
  are left out until their own guidance covers self-wake; long-horizon agents, for
  example, are told to use the SDK's cron tools.
- There is no target input. The target is always the caller's session
  (`{ adapter: 'hyperneo', id: caller.sessionId }`) and `createdBySession` is the
  caller's session id.
- Create refuses with `exists` when `getBySource('self_wake', caller.sessionId)`
  already returns a schedule, whatever its status.
- List and delete only see `self_wake` schedules whose target is the caller's
  session. Any other id answers `not_found`.
- Cadence passes the existing `requireValidCadence` and one more gate: a `cron`
  must have exactly five fields. The scheduler also accepts six-field cron with a
  seconds field (`*/10 * * * * *` runs every 10 s), so this gate is what holds cron
  to a one-minute step. `every` must be at least 60 s and `once` a future time, as
  today. 60 s is the minimum; nothing goes lower.

When the session is closed, the next due time ends the schedule as `target_gone`.
Neo and the user still see and manage these schedules with the existing
`schedule.session.list`, `runs`, `pause`, `resume` and `delete`.

## Desktop worker surface

A desktop-control worker runs with the `desktop` tool profile. Its operations MCP
registers only the desktop catalog tools and `report`, and the dispatcher admits
only `DESKTOP_OPERATIONS` (`desktop.call`, `message.send`) for that profile, and
the query builder passes only `DESKTOP_WORKER_TOOLS` as the session's
`allowedTools`. Three changes put self-wake on that surface:

- Add `schedule.self.create`, `schedule.self.list` and `schedule.self.delete` to
  `DESKTOP_OPERATIONS`, so the dispatcher admits them for a desktop caller.
- In the operations MCP's desktop branch, register `schedule_self_create`,
  `schedule_self_list` and `schedule_self_delete` next to `report`, each invoking
  its operation with the tool's arguments as input, the way `report` invokes
  `message.send`.
- Add those three tool names to `DESKTOP_WORKER_TOOLS` in the desktop worker
  profile, so the session's `allowedTools` lets them run without a permission
  prompt. The desktop long-horizon template reads the same list.

These are the only gates on that surface. Its other desktop rules (no built-in
tools, no skills or agents, tool search off) do not filter MCP tools. The
admission gates above still decide who may call them.

## Worker guidance

Add this paragraph to the worker blocker guidance, right after the paragraph that
forbids polling, in the same change as the operations:

> If the task itself needs a regular look at something no event reports, such as a
> queue, call `schedule.self.create` (the `schedule_self_create` tool on a desktop
> worker) with a cadence of at least 60 seconds and a note saying what to check. Each due time wakes you with that note while you are idle;
> do the check, act on what changed, and end the turn. Delete the schedule with
> `schedule.self.delete` (`schedule_self_delete`) when the task no longer needs it. Use this instead of
> sleep loops, background watchers or the SDK's cron tools, and never to wait for
> CI, reviews or Neo.

## Verify

With an isolated daemon, a desktop-control worker that Neo started with
`neo.todo.add` and `desktopApps` on a non-Anthropic model sees the three
`schedule_self_*` tools and creates a 60 s `self_wake` schedule with
`schedule_self_create`, and the session records no permission request for that
call. A non-desktop worker does the same through the
operations MCP, and a plain session nobody started as a worker is refused. Each
receives the note on consecutive due times with the
same note, a due time while it is running is recorded as `skipped_busy`, a second
worker cannot list or delete the first worker's schedule, `everyMs: 30000` and
cron `*/10 * * * * *` are refused, a second create from the same worker answers
`exists`, and after delete no further wake arrives.
