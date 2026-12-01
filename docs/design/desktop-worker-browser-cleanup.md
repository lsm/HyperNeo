# Close the browser tabs a desktop worker opened

Status: design. Scope: Google Chrome, HyperNeo desktop workers (`desktop.call`).

## Problem

A desktop worker opens Chrome windows and tabs with ordinary input (`press_key` Cmd+N or Cmd+T, `click` on a link). Nothing closes them afterwards. They pile up across todos.

Nothing tracks them today. `desktop.call` (`packages/daemon/src/lib/desktop/call-operation.ts`) sends one `dispatch` request to the desktop host and writes an audit row. The host (`Drivers::request` in `packages/desktop/src-tauri/src/desktop_drivers.rs`) runs the tool on the worker's driver channel and keeps no record of what the action created. When a todo finishes, `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) archives the worker through `neo.session.archive` (`packages/daemon/src/lib/neo/session-archive-operation.ts`). Neither path talks to the desktop host.

## Rule

Close a tab only when the host knows the worker created it. When ownership is uncertain, the tab stays open. A tab that appears during a worker's click could be the human's, so diffing tab lists is not enough. By the human's decision, a tab the worker created stays the worker's: if the human takes it over and keeps using it, it still closes when the todo ends.

## Design

1. **The host creates the worker's tab.** Add one tool to `tool-catalog.json`, `open_tab` (Chrome only, no arguments). The host handles it itself in the `dispatch` branch of `Drivers::request`, after the same app grant check as other Chrome tools. It sends one Apple Event to Chrome: `make new window` with `given name` set to a fresh token, `hn-<uuid>`, and reads the id of that window's tab. Chrome's scripting dictionary makes `given name` writable; it is the title the human would set with Window > Name Window. The tool returns the window for the next `get_window_state`, and the worker types the address as it does today. The tool description tells workers to open pages this way; tabs opened by Cmd+T, Cmd+N or a link are not tracked and stay open.
2. **One record per created tab.** The host appends `{todo, pid, token, tab}` to `opened.json` in the worker's record directory (`records/workers/<worker>`). `pid` is the Chrome process that made the tab. If the host crashes after Chrome makes the window but before this write, that one window stays open untracked. That is the safe side: a human tab is never closed, and the human can close the window.
3. **One new host action, `closeEnded {todos}`.** `todos` is the list of todos that may still use the desktop. The host handles one `closeEnded` at a time, under the same worker slot lock as that worker's dispatches. It skips a record when its todo is in `todos`, or when any dispatch for its todo reached the host since the previous `closeEnded`. Such a dispatch may have read a newer live list than this sweep, so the todo may be live again; the next sweep decides. A todo that becomes live again but has not dispatched yet loses its old tab before its worker acts in it; the worker opens a new one with `open_tab`. For each remaining record:
   - Send one Apple Event addressed to process `pid`: close every tab whose id is `tab` in every window whose `given name` is `token`. Chrome checks the process, the window name and the tab id in that one event. A tab the human moved into the window has another id; the worker's tab moved to another window is not in the named window; a restarted Chrome is another process and the event fails. In each case nothing closes.
   - Drop the record when the event succeeds, or when process `pid` no longer exists.
   - A reused `pid` is safe. The close also needs the window named with `token`, a random value only the host sets, so a later Chrome cannot hold a human tab in a window with that name.
   - On any other Apple Event error, including denied automation, keep the record for the next sweep.

   With no records, the action returns at once and sends no Apple Event.

4. **One daemon sweep, on the existing driver refresh.** `refreshDriverWork` in `packages/daemon/src/lib/neo/service.ts` already runs every 60 seconds (`scheduleDriverRefresh` in `driver-refresh.ts`). After the todo refresh, it reads the live todo list and sends `closeEnded`. It runs at most one sweep at a time and reads the list only after the previous sweep's reply, which the skip rule in step 3 relies on. The list is the one `desktop.call` already sends as `todos` (`call-operation.ts`, the `readDesktopTodos(db)` filter on active or paused worker sessions); move that expression into one helper both use. A todo leaves the list when it finishes or its ask closes, and when its worker session ends or is archived. So one sweep covers both todo end and `neo.session.archive`. A failed send is logged and retried by the next sweep. Records live on the host until the close is confirmed, so the daemon keeps no cleanup state and release and archive never wait for it.

Remote workers need no routing. `desktop.call` dispatches only to the local host, and `readDesktopTodos` reads only local workers (`json_extract(s.ref, '$.daemon') IS NULL`). Each daemon sweeps only its own host, and records are matched by todo id, not worker id. Another daemon's worker with the same session id is never touched.

## Permissions

`open_tab` and cleanup use Apple Events to Chrome. `Info.plist` already declares `NSAppleEventsUsageDescription`. macOS asks the human once for "HyperNeo → Google Chrome" automation. If it is denied, `open_tab` returns `automation_not_allowed` and records nothing.

## Limits

- Chrome only.
- Tabs a worker opens other than through `open_tab` stay open. A worker window closes only when its recorded tab was its last.

## Tests

- Host unit tests: `open_tab` records exactly the tab it created. `closeEnded` closes only recorded tabs of ended todos, and skips a todo that dispatched since the previous sweep. It closes nothing when the tab moved, another tab moved in, or Chrome restarted. It keeps a record when automation is denied.
- Daemon unit test: the driver refresh sends `closeEnded` with the same live list `desktop.call` sends. It completes normally when the socket is missing.
- Verify journey: with a human tab open in Chrome, a desktop worker opens a page with `open_tab`. After the todo is done, the worker's window is gone and the human's tab remains.
