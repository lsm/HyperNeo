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
and todo before the retry. Under the foreground lock, recheck the lease,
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
For these waits, `desktop.call` publishes a follow-up in the owning matter's Neo
conversation. Key the publication by todo and wait reason to suppress
duplicates. With four occupied slots the user sees

> Four workers are already using the desktop. Yours will wait a little.

Substitute the actual count, including “One worker is”. For `window_busy`
say “Another worker is using that window. Yours will wait a little.”
For `desktop_busy` say “The desktop is busy. Yours will wait a little.”
Socket pressure and Locked Use can also return busy. Never infer a count
from them. Workers retry without asking the user to act.

## One keyboard and pointer

Keep the [host's window leases](computer-use.md) keyed by process instance
and native window ID. Process-wide operations still conflict with every
window of that process. Chrome's `open_tab` currently targets the process,
so one opener would block the next. Under the input lock, respect existing
process-wide leases but reserve only the newly created window. Verify its
ID before returning it. If uncertain, require a fresh read.

Spaces share the pointer and keyboard. Raising a window can switch Spaces,
redirect keystrokes or move another window under a pending click. Even a
background click can raise a window. Extend the existing foreground lock
to cover the whole driver action, including preflight, hidden-window reads,
launch, clipboard access and any foreground retry. Acquire once after the
worker slot and target lease. Hold the lock until the action finishes or
the driver confirms it stopped. Only passive window listings may overlap,
and only outside Locked Use.

A second worker can raise its window after the first read finishes.
Each worker must recheck focus before its next input.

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

List open app windows and running browsers locally, including Chrome windows
and tab IDs where already authorized. Match against the host's `opened.json`
records. Add an optional creation time at `open_tab`. Check records at least
24 hours old first. Missing age gets normal priority. Age alone never
authorizes a close.

A tab is useless only if its todo is absent from the live list, the todo
has had no dispatch since the last sweep and no worker leases its window.
Under the worker slot and input lock, check those guards and close only
the recorded tab by Chrome process, random window name and tab ID in one
event. The window disappears if that was its last tab. Leave moved tabs,
untracked windows, other browsers and uncertain matches alone. Never quit
an app. Include counts of windows seen, verified tab closures and skips in
the review details. Exclude titles and URLs. A retired record alone does
not prove a closure.

A lease permits a raise but proves nothing about who opened a window.
Safari and Firefox lack the Chrome creation record. Count their untracked
windows by browser in the nightly report and leave them open. Never infer
ownership from age, title or which window was in front. Reuse the leased
window throughout recovery so failed reads do not accumulate Safari windows.

## Implementation PRs in merge order

1. Bring a leased browser window to the front on request and read it again.
   Estimate: 4 files, 65 lines, 80 test lines
2. Enforce one host and serialize input, including cleanup.
   Estimate: 4 files, 145 lines, 110 test lines
3. Publish wait replies from desktop refusals, including the host count.
   Estimate: 6 files, 95 lines, 85 test lines
4. Scope Chrome creation to its new window and guard leased tabs during cleanup.
   Estimate: 4 files, 100 lines, 80 test lines
5. Share the guardian across admitted workers with serialized handoff and Stop.
   Estimate: 3 files, 160 lines, 140 test lines
6. Enable four FIFO slots and update worker guidance.
   Estimate: 7 files, 120 lines, 125 test lines
7. Add inventory and age priority to the host sweep with guarded close counts.
   Estimate: 4 files, 165 lines, 100 test lines
8. Include the sweep in nightly review delivery.
   Estimate: 5 files, 65 lines, 65 test lines

On a signed build with the Mac locked, fill four slots. Interleave raises
and typing in two windows. Verify one guardian, continuous cover, correct
input targets and one queue reply for the fifth worker. End one todo and
watch the fifth join. Interrupt a handoff with human input and verify
relock before further work. Run cleanup under cover and fully locked.
Only an ended worker's recorded tab may close. Verify any deferred close
on the next authorized refresh. Keep a live tab, a human tab and untracked
Safari windows open.
