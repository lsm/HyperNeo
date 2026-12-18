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
  WorkerDrivers.test_open_tab_leases_the_created_window_until_todo_end \
  WorkerDrivers.test_close_ended_closes_only_recorded_tabs_of_ended_todos
```

The host tests must pass. Check for
`closeEnded=ended_todos_only broken_record=skipped redispatched=next_sweep denied=kept chrome_quit=dropped`
and `OK`. The fixture intercepts native Apple Events before delivery. It checks
the sender and target processes, the created window, the first tab ID and
both predicates in the close request. A denied close keeps its record.
Quitting Chrome drops it. An unreadable record leaves other workers unaffected.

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
