# Close the browser tabs a desktop worker opened

Status: design. Scope: Google Chrome, HyperNeo desktop workers (`desktop.call`).

## Problem

A desktop worker opens Chrome windows and tabs with ordinary input (`press_key` Cmd+N or Cmd+T, `click` on a link). Nothing closes them afterwards. They pile up across todos.

Nothing tracks them today. `desktop.call` (`packages/daemon/src/lib/desktop/call-operation.ts`) sends one `dispatch` request to the desktop host and writes an audit row. The host (`Drivers::request` in `packages/desktop/src-tauri/src/desktop_drivers.rs`) runs the tool on the worker's driver channel and keeps no record of what the action created. When a todo finishes, `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) archives the worker through `neo.session.archive` (`packages/daemon/src/lib/neo/session-archive-operation.ts`). Neither path talks to the desktop host.

## Rule

Close a tab only when the host knows the worker created it. When ownership is uncertain, the tab stays open. A tab that appears during a worker's click could be the human's, so diffing tab lists is not enough.

## Design

1. **The host creates the worker's window.** Add one tool to `tool-catalog.json`, `open_tab` (Chrome only, no arguments). The host handles it itself in the `dispatch` branch of `Drivers::request`, after the same app grant check as other Chrome tools. It sends one Apple Event to Chrome: `make new window` with `given name` set to a fresh token, `hn-<uuid>`. Chrome's scripting dictionary makes `given name` writable; it is the title the human would set with Window > Name Window. The tool returns the window for the next `get_window_state`, and the worker types the address as it does today. The tool description tells workers to open pages this way; tabs opened by Cmd+T, Cmd+N or a link are not tracked and stay open.
2. **One record per created window.** After Chrome confirms the window, the host appends `{token, todo, created}` to `opened.json` in the worker's record directory (`records/workers/<worker>`). `created` is the wall-clock time of that write. The token is unique, so it names the worker's window in any Chrome process. Tab and window ids restart with Chrome and are never used to close anything.
3. **One new host action, `closeEnded {todos, readAt}`.** `todos` is the list of todos that may still use the desktop, and `readAt` is when the daemon read it. The host considers only records with `created < readAt` whose todo is not in `todos`. A record made after the read is skipped, even if its todo is missing from the list. A dispatch needs a live todo, so a record made before the read whose todo is missing belongs to a todo that has ended. For each such record:
   - In one Apple Event, close the window whose `given name` is the token, only if it holds exactly one tab. Chrome evaluates the name and the tab count in that event, so a restart cannot slip between check and close.
   - Read the window names again. Drop the record when no window has the token.
   - If the window holds more than one tab, the other tabs' owner is uncertain. Leave the window open and drop the record.
   - On any Apple Event error, including denied automation, keep the record for the next sweep.

   With no records, the action returns at once and sends no Apple Event.

4. **One daemon sweep, on the existing driver refresh.** `refreshDriverWork` in `packages/daemon/src/lib/neo/service.ts` already runs every 60 seconds (`scheduleDriverRefresh` in `driver-refresh.ts`). After the todo refresh, it reads the live todo list and sends it as `closeEnded {todos, readAt}`. That list is the one `desktop.call` already sends as `todos` (`call-operation.ts`, the `readDesktopTodos(db)` filter on active or paused worker sessions); move that expression into one helper both use. A todo leaves the list when it finishes or its ask closes, and when its worker session ends or is archived. So one sweep covers both todo end and `neo.session.archive`. A failed send is logged and retried by the next sweep. Records live on the host until it confirms the window closed or gone, so the daemon keeps no cleanup state and release and archive never wait for it.

Remote workers need no routing. `desktop.call` dispatches only to the local host, and `readDesktopTodos` reads only local workers (`json_extract(s.ref, '$.daemon') IS NULL`). Each daemon sweeps only its own host, and records are matched by todo id and window token, not worker id. Another daemon's worker with the same session id is never touched.

## Permissions

`open_tab` and cleanup use Apple Events to Chrome. `Info.plist` already declares `NSAppleEventsUsageDescription`. macOS asks the human once for "HyperNeo → Google Chrome" automation. If it is denied, `open_tab` returns `automation_not_allowed` and records nothing.

## Limits

- Chrome only.
- Tabs a worker opens other than through `open_tab` stay open, and so does a worker window that gained a second tab.

## Tests

- Host unit tests: `open_tab` records exactly the window it created. `closeEnded` closes only recorded one-tab windows of ended todos and skips records made after `readAt`. It keeps a record when the close fails or automation is denied, and leaves a window with extra tabs open.
- Daemon unit test: the driver refresh sends `closeEnded` with the same live list `desktop.call` sends. It completes normally when the socket is missing.
- Verify journey: with a human tab open in Chrome, a desktop worker opens a page with `open_tab`. After the todo is done, the worker's window is gone and the human's tab remains.
