# Share one Mac across four desktop workers

Allow four workers per Mac, including under Locked Use. Two Chrome windows
can serve two workers. Two tabs in one window share focus and must take turns.
The Mac delivers one action at a time.

## Bring a covered browser forward first

A newly opened Firefox or Safari window can stop painting behind another
app under the Locked Use cover. After navigation the screenshot still shows
New Tab, the accessibility tree has no page content and `ui_tree_revision`
stays unchanged. A restart can mask this by bringing Firefox to the front.

Today `get_window_state` tries to raise off-Space windows and windows it
can prove are completely covered by other apps. It ignores the raise result.
Give the worker one explicit recovery on that same read, `raise: true` in
`tool-catalog.json`. Retry the same window instead of opening another one.

The host consumes the flag. Require a window already leased to this worker
and todo before the retry. If the lease has ended, require a new ordinary
read to acquire it. Under the foreground lock, recheck the lease,
app grant, process instance, native window ID, cancellation and five
seconds of human inactivity. Call the driver's `bring_to_front` for that
window even if coverage is partial or unknown.

Under Locked Use, wait for the guardian's covered unlock. Raise the target
above ordinary app windows only. Keep every display covered throughout.
Hold the lock through a bounded wait for the exact window to come forward
and a fresh window capture and accessibility read without `since`. A raise
alone cannot prove the browser painted. If the window never comes forward,
fail the read. The worker must see the expected page before acting.
Never lower the cover to force a repaint.

Prove this first PR on a locked Mac with Firefox and Safari. Obscure the
browser with another app during navigation to a local page. The retry must
show its unique heading in both the screenshot and accessibility tree
without restarting or exposing the desktop. If a browser still cannot
paint under the cover, report that limitation and stop before input.

## Admission and the reply

Read `HYPERNEO_DESKTOP_MAX_WORKERS` once at Desktop startup. Accept integers
1–4, default to 4 when unset or invalid. Set 1 for today's single worker.
Keep one control host per Mac. The current `control.lock` covers one data
directory, so also take a machine-wide exclusive host lock before serving
desktop calls. A second host must decline control even with a different
data directory.

In `desktop_desk.rs`, admit the first N distinct workers in the existing
FIFO. Retries keep their place. Keep the existing stop, cancellation, ended
todo and three-minute idle rules. Never recycle a slot during a call or
while driver exit is uncertain.

When full, return `desktop_queued` immediately on the first wait. Include
the occupied count on every queued reply. Keep the bounded wait on retries.
Only `desktop_queued` triggers a reply. Publish it once per todo in the
owning matter's Neo conversation, using the actual count (“One worker is”
for one). Retry `window_busy` and `desktop_busy` silently.

> Four workers are already using the desktop. Yours will wait a little.

## Window leases

Keep each [window lease](computer-use.md) for the worker's entire slot
while its todo is live. Remove the separate 30-second window expiry.
Release settled leases on slot departure, todo end or loss of the window
or process instance. Keep in-flight and unconfirmed actions pinned.

In `desktop_drivers.rs`, choose the lease by operation after checking grants.

- `list_windows` (including by PID) and `clipboard_status` take no lease.
- `clipboard_clear` and `clipboard_save` take no app or window lease.
  Serialize them with all other clipboard access under the input lock.
  Recheck grants, idle or card requirements and pasteboard change count
  before writing. Refuse a changed clipboard.
- `open_tab` takes the input lock and immediately refuses with `window_busy`
  on a conflicting process lease. Create the Chrome window and lease only
  its verified native ID before returning. Require a fresh read if uncertain.
- Window actions lease the process instance and native window ID. Only
  app-wide actions reserve the whole process and conflict with all its windows.

## One keyboard and pointer

Spaces share the pointer and keyboard. Raising a window can switch Spaces,
redirect keystrokes or move another window under a pending click. Even a
background click can raise a window. Extend the existing foreground lock
to cover the whole driver action, including preflight, hidden-window reads,
launch, clipboard access and any foreground retry. Acquire once after the
worker slot and any required target lease. On timeout return `desktop_busy`
without sending input. Never wait for a lease while holding the input lock.
Hold the lock through completion or confirmed stop. Only passive window
listings outside Locked Use may overlap.

After waiting, recheck cancellation, grants, the exact window and current
UI revision. Require fresh focus and hit checks before foreground input.
Keep the human-idle and approval gates. Refuse stale or ambiguous targets
and require a fresh read. For cross-call clipboard use, require the same
worker's verified pasteboard change count. Never replay uncertain input.

## One Locked Use session per Mac

Today `locked_use.rs` binds the guardian to the first worker. Keep one
guardian in the host's `Gatekeeper`. Replace the single owner in `Owned`
with the admitted workers using that session. The first eligible call
starts it. Others wait through startup and join only after covered unlock.
The Mac reports unlocked behind the cover, so consult the gatekeeper on
every call. Each worker still needs its own live todo, grants and leases.

Serialize covered calls, including listings, under the same input lock.
After acquiring it, revalidate the session and worker at `act`. Hand off
only after the previous action settles. One worker can raise and read
Firefox, then another can raise and read Safari without another unlock.
Only admitted work renews the two-minute guardian timeout.

An ended or idle worker leaves without interrupting the rest. Relock on
last departure or guardian timeout. Preserve Stop's guarantee by ending
the whole session when a participant is explicitly stopped.
Human input, lost cover or an uncertain driver stop also halt handoffs.
Invalidate pending calls, wait for confirmed release and keep the existing
suppression and recovery rules.
Remaining workers keep their queue positions and retry through admission.

## Nightly cleanup

At `memory_review` delivery, before starting the child that reviews memories
and stuck work, request an inventory from the existing [Chrome sweep](desktop-worker-browser-cleanup.md).
Keep driver refresh cleanup. Both paths use `closeEnded` with fresh
`liveDesktopTodos`. Coalesce overlapping sweeps before reading that list.
Bound the nightly wait and report a skip if Desktop is busy or offline.

During Locked Use, take a turn between actions under the same lock and
cover. Cleanup cannot start or prolong a guardian session. With the Mac
fully locked, use only passive inventory and already authorized background
Chrome events. Never raise a window, send keys or prompt. If the lock
prevents inspection or closing, retain the record for the next refresh
with access. Skip during guardian startup, relock or suppression.

Only Chrome tabs created by `open_tab` can close automatically. List open
windows and browsers locally. Check every `opened.json` record on every
sweep, however old. Age and a worker's lease never establish ownership.
Leave Safari and Firefox windows and tabs opened by shortcut or link
alone. Count skipped windows by browser.

Under the worker slot and input lock, match the recorded Chrome PID and
random window name to exactly one native window in a fresh listing.
Verify its process instance and native ID. Skip missing or ambiguous
matches. Reserve that window until the close finishes. Skip immediately
if any window lease on that target or process-wide lease conflicts.

A recorded tab is useless when its todo is absent from the live list and
has had no dispatch since the last sweep. Recheck both before closing
only the recorded tab by PID, window name and tab ID in one event. A moved
tab stays open. The window closes with its last tab. Never quit an app.
Report counts by browser, verified closures and skips without titles or URLs.
Retiring a record alone does not prove closure.

## Implementation PRs in merge order

1. Bring a leased browser window to the front on request and read it again.
   Estimate: 4 files, 65 lines, 80 test lines
2. Serialize desktop actions including cleanup. Update `computer-use.md`.
   Estimate: 5 files, 120 lines, 90 test lines
3. Publish the host count when the desktop queue fills.
   Estimate: 6 files, 80 lines, 65 test lines
4. Tie leases to slots, exempt listings and clipboard calls, and guard
   Chrome window creation and cleanup. Update leases in `computer-use.md`.
   Estimate: 6 files, 145 lines, 115 test lines
5. Share the guardian across admitted workers with serialized handoff and Stop.
   Estimate: 3 files, 160 lines, 140 test lines
6. Enforce one FIFO per Mac with the host lock and four slots by default.
   Update worker guidance and the admission rules in `computer-use.md`.
   Estimate: 8 files, 145 lines, 145 test lines
7. Inventory open windows and count verified closures in the host sweep.
   Estimate: 4 files, 135 lines, 90 test lines
8. Include the sweep in nightly review delivery.
   Estimate: 5 files, 65 lines, 65 test lines

With two Chrome windows, pause one worker for 35 seconds. The other can
list Chrome by PID, use the clipboard and work in its own window, but
cannot take the paused worker's window. The first can still raise it.

On a signed build with the Mac locked, fill four slots. Interleave raises
and typing in two windows. Verify one guardian, continuous cover, correct
input targets and one queue reply for the fifth worker. End one todo and
watch the fifth join. Interrupt a handoff with human input and verify
relock before further work. Run cleanup under cover and fully locked.
Only an ended worker's recorded tab may close. Verify any deferred close
on the next authorized refresh. Keep a live tab, a human tab and untracked
Safari windows open.
