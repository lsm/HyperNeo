# Close the browser tabs a desktop worker opened

Status: design. Scope: Google Chrome, HyperNeo desktop workers (`desktop.call`).

## Problem

A desktop worker opens Chrome windows and tabs with ordinary input (`press_key` Cmd+N or Cmd+T, `click` on a link). Nothing closes them afterwards. They pile up across todos.

Nothing tracks them today. `desktop.call` (`packages/daemon/src/lib/desktop/call-operation.ts`) sends one `dispatch` request to the desktop host and writes an audit row. The host (`Drivers::request` in `packages/desktop/src-tauri/src/desktop_drivers.rs`) runs the tool on the worker's driver channel and keeps no record of what the action created. When a todo finishes, `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) archives the worker through `neo.session.archive` (`packages/daemon/src/lib/neo/session-archive-operation.ts`). Neither path talks to the desktop host.

## Design

The unit is a Chrome tab. A window the worker opened is closed when its last tab closes, so windows need no separate record.

1. **Record in the host, around each Chrome action.** In the `dispatch` branch of `Drivers::request`, when the resolved bundle is `com.google.Chrome` and the tool is an input tool (`click`, `double_click`, `right_click`, `drag`, `type_text`, `press_key`, `set_value`, `scroll`), read Chrome's tab ids before and after the driver call (`active.channel.call(tool, ...)`). Use one Apple Event, `id of every tab of every window`. Tab ids are stable for the life of the tab. Append the new ids to `opened.json` in the worker's existing record directory (`records/workers/<worker>`), each with the call's `todo`. Read-only tools (`list_windows`, `get_window_state`, `zoom`) and `launch_app` are skipped.
2. **One new host action, `closeOpened {worker, todo?}`.** It closes the recorded tabs that still exist (`close tab id N`), for that todo, or for every todo when `todo` is absent. Then it removes them from `opened.json`. Ids that no longer exist are dropped. A tab is never closed unless this worker's action created it, so windows and tabs the human opened stay open. The action is idempotent: a second call finds nothing.
3. **Two daemon triggers.** Both send over the control socket with the short connect-write-close pattern that `askApp` in `stop-operation.ts` uses. A missing socket or failure is logged and ignored, so cleanup never blocks release or archive.
   - Todo end: in `releaseNeoTodoWorkers`, before `releaseWorker`, send `closeOpened {worker: row.ref.id, todo: row.todoId}` for each finished row. This covers workers that are kept for reuse and never archived. Rows remain in `finishedWorkers` until released, so a host that was down receives the call on a later pass.
   - Session archive: in `archiveSession` (local route), after `result.ok`, send `closeOpened {worker: ref.id}`. The worker key is the same one `desktop.call` uses (`readDesktopTodos` reads `json_extract(s.ref, '$.id')`).

## Permissions

Reading and closing tabs uses Apple Events to Chrome. `Info.plist` already declares `NSAppleEventsUsageDescription`. macOS asks the human once for "HyperNeo → Google Chrome" automation. Until the human allows it, recording is skipped and the action runs as it does today.

## Limits

- Chrome only. Other browsers keep today's behavior.
- If the human opens a tab during the fraction of a second that a worker's Chrome action runs, that tab is attributed to the worker.
- Each Chrome input action costs two tab reads, each about one Apple Event round trip.

## Tests

- Host unit test: with a fixture tab list before and after a dispatch, `opened.json` gains exactly the new ids under the call's todo. `closeOpened` closes only those ids and leaves the others open.
- Daemon unit tests: `releaseNeoTodoWorkers` and `neo.session.archive` each send one `closeOpened` with the right worker and todo, and finish normally when the socket is missing.
- Verify journey: a desktop worker opens a tab in a window the human already had open. After the todo is done, that tab is gone and the human's tabs remain.
