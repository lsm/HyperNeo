# Close the Chrome windows a desktop worker opened

A worker opens a Chrome page with the `open_tab` desktop tool. HyperNeo Desktop
names the new window with a random token and records the tab id, window name
and Chrome process. On the daemon's driver refresh it receives `closeEnded`
with the live todos and closes the recorded tabs of every other todo, unless
that todo dispatched since the previous sweep.

## Host contracts (CI)

Build the embedded-host fixture as in `desktop-driver-private-channel.md`, then
run on a Mac:

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml -- tabs::
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_close_ended_closes_only_recorded_tabs_of_ended_todos
```

Pass prints 7 passed tests, then
`closeEnded=ended_todos_only broken_record=skipped redispatched=next_sweep denied=kept chrome_quit=dropped`
and `OK`. The fixture puts a fake `osascript` first on PATH and sends no Apple
Event. It checks that a sweep with no records sends nothing, that each close
names the process, the window name and the tab id in one script, and that
denied automation keeps the record while a quit Chrome drops it, and an unreadable `opened.json` in another worker directory is left alone without stopping the sweep.

The daemon side runs in Vitest:
`cd packages/daemon && bunx vitest run tests/unit/1-core/operations/desktop-call.test.ts -t "tab sweep"`.
The sweep sends the same live list `desktop.call` sends, and returns
`desktop_app_not_connected` when the socket is missing.

## Real Chrome (human-operated Mac)

Needs a signed HyperNeo Desktop build, Google Chrome running with one human tab,
and the human to choose Allow when macOS asks to let HyperNeo control Google
Chrome.

1. Start a desktop todo with Chrome in its apps. Have the worker call
   `open_tab`, then `get_window_state` on the returned window and type an
   address.
2. Expect a new window whose title is the returned `hn-…` name, with the page.
3. Mark the todo done. Within about a minute, the worker's window closes and
   the human's tab stays open.
4. Repeat with the worker's tab dragged into the human's window before the todo
   ends: nothing closes.
