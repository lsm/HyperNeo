# Scheduled work

A person asks once, can see what happened and only hears from Neo when needed.
Scheduled shows one row per user plan. The daemon owns time and recovery.
Neither a busy Neo conversation nor a retired worker should lose the plan.

## Who does the work?

Choose the cheapest authorized route when saving the plan. Recheck permissions,
evidence and capabilities in core at each occurrence, before spending a model turn.

| Request | Default route | Evidence |
| --- | --- | --- |
| Remind me tomorrow | Write a durable user notification directly | Notification recorded, distinct from push and read |
| Monitor a feed | Run a registered read-only check, compare its cursor with the last successful sample | Checked at, changed or unchanged |
| Produce a daily report | Check for a valid result or an existing task for this period, otherwise start one fresh worker | Accepted task with the agreed report |
| Coordinate several workers or resolve conflicting results | Ask Neo with the specific decision and evidence | Linked decision or work |

A check can finish the occurrence without a model. A change needing interpretation
can start a worker. A failed check is never “unchanged”. Where no deterministic
check exists, disclose the model cost before enabling recurring worker checks.
Only registered operations with validated inputs can run directly. No arbitrary
commands from schedule text.

Start an isolated conversation per independent run. Pass the approved brief,
scope, completion check, relevant last result and bounded references. Keep history
in the plan. Reuse only when continuity is explicitly required and permitted by
session policy. If required context is unavailable, ask for recovery. Never silently
substitute an unrelated session. Release through normal worker lifecycle rules.

Use the existing task admission, start and completion gates with a reference to
the accepted recurring instruction and occurrence. A one-time approval grants
no recurring authority. Never fabricate a user input or bypass an approval via
an internal caller. Recheck revocation before action. Route human decisions to
one Inbox item. Wake Neo only for coordination or judgment that the worker cannot
supply. Normal completion stays in Scheduled unless the user requested a report.
Preserve mandatory safety notices.

## What people see

Chat and the plus button share one preview. Show a short name, action, executor,
next two dates when recurring, time zone, proof of success and reporting policy.
Clarify missing scope or timing. Save explicit instructions directly where allowed,
offer undo and require confirmation for broader scope or new recurring authority.

Keep Inbox, Scheduled and Goals fixed. Scroll only the list. Show each plan once,
first under Needs attention, then Running or Waiting, then by next occurrence
under Today, Tomorrow or Later. Collapse Paused and Ended. Unresolved outcomes
stay visible even after ending. Example rows:

    Daily report                 07:00
    Finished today at 07:06 · View report

    Feed check                   13:30
    Checked at 11:30 · No changes

Use local dates consistently and show the plan zone when different. Wrap time
below long titles on narrow screens. Keep raw instructions and cron in details.
Open details in the same work panel on web and tablet, push on phones. Preserve
scroll on return. Show evidence and linked work first, then next time, edit,
run now, pause, resume or end, then history by period with attempts expandable.
Keep controls keyboard and touch accessible. Ending retains history.

Keep stale data labeled offline, disable writes, refresh on reconnect and on
owner marks including result changes. Isolate history errors from the list.
Old servers show a target-only scope notice. Unsupported rules stay read-only.

## Ownership and compatibility

Today session-schedule-repository.ts filters by target. SessionSchedules.tsx
and phone clients request one target. Delivery elsewhere hides a plan.
Add an owner-scoped projection to schedule.session.list. Resolve the authorized
owner server-side within the paired server and conversation. Select user reminders
by trusted createdBySession, normalizing equivalent local references. Only fall
back to a proven local owner target when creator data is absent. Exclude conflicting
or ambiguous ownership and internal wakes, memory maintenance and probes.

Apply the same scope to details, mutations, history, evidence and activity marks.
Check access to the destination separately. Preserve authorized target views and
worker self operations. Keep old wire shapes readable. Legacy reminders keep
their delivery semantics until explicit conversion with a preview. Never infer
recurring authority from old text. Show historical fired as delivered only.

## One result per period

Keep the existing queue and schedule fire pipeline. Separate the original due
period from retry timestamps in session_schedule_runs. Persist the stable period
identity and link attempts to the admitted task or notification. Derive results
from evidence. Do not copy task status or reports. A daily plan keys by plan and
business date in its zone, other plans by plan and original slot. Freeze the rule
revision when claimed. Editing time cannot reopen a settled daily period.

- Atomically claim before dispatch. Use the same period key for task admission
  and delivery deduplication. Recover by lookup after a crash. An uncertain
  external send requires reconciliation, never blind replay. Retry proven
  pre-delivery failures after 1, 5 and 15 minutes within the allowed window.
- Busy workers wait for availability with bounded fallback. Avoid overlap.
  Coalesce monitor checks. After downtime run only the latest still-valid work,
  show missed counts and deliver late one-time reminders labeled late.
  Ask before expired external actions. Surface stalled work once.
- Run now previews which upcoming period it satisfies. Open existing work
  if claimed. Manual monitor refresh leaves the cadence intact. Retrying failed
  work retains its period and checks earlier effects first.
- Serialize pause, end and revision-checked edits against claims. Claimed work
  continues unless separately cancelled. Skip paused time on resume and confirm
  overdue one-offs. Use the same calendar calculation for preview and dispatch.
  Choose the first valid instant after a clock gap and the first occurrence of
  repeated local time. Fixed intervals measure elapsed time.

For a daily scan with several fallback checks, keep checking within the day's
window until a valid dated report exists. Follow an existing task instead of
creating another. Stop checks on success. A file name alone proves nothing.
Measure missed periods, duplicate tasks, model calls and tokens separately.

## Delivery plan

Measured the scheduler, storage, shared and web surfaces plus task admission.
The first series changes visibility only. Each PR starts from the merged base.

1. Pin target listing, activity and delivery history in operation tests.
   Estimate: 3 files, 0 lines, 120 test lines
2. Build the owner read in the storage gateway with isolation fixtures.
   Estimate: 3 files, 100 lines, 110 test lines
3. Wire the authorized list option in scheduler operations and shared types.
   Estimate: 4 files, 85 lines, 95 test lines
4. Publish owner invalidations at the schedule mark writer.
   Estimate: 3 files, 70 lines, 90 test lines
5. Wire the web work tab to that view, preserving standalone target reads.
   Estimate: 4 files, 110 lines, 115 test lines

Follow with the native client against the same contract. Before enabling writes,
split the next series into measured PRs for ownership gates, period claims,
direct reminders, checks, fresh worker admission, evidence and recovery, then
creation and editing. Keep one decision path per plan. Pilot with a read-only
daily report before external actions. Verify two owners, busy and missing targets,
concurrent taps, restart after dispatch, lost receipts, clock changes and revoked
permissions. A completed period must trigger zero further model calls.
