# Check desktop app scope before input

Build the [desktop peer fixture](desktop-peers.md) on macOS with Finder running.
Use its temporary home and simulated driver. No real click or typing is needed.

```sh
python3 packages/desktop/tests/worker-drivers.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  WorkerDrivers.test_dispatch_refuses_an_app_outside_the_todo_scope
```

Expect exit zero and `todo_scope=refused no_dialog=1 no_driver=1`. The owner
would approve the app, but the daemon did not include it in this todo.

Then run [whole-task sites](desktop-task-grant.md) and
[approved clicks](desktop-approved-click.md). Expect four and two driver
clicks respectively, with four refusals in each run. A payment approval can
add its own origin only. A changed page must invalidate the approved click.

On Windows or Linux, run `cargo check --locked --manifest-path packages/desktop/src-tauri/Cargo.toml --lib`
with the desktop build prerequisites. The worker must compile without Apple
frameworks. This checks portability only. Native document, default button and
point evidence remain unavailable until the platform supplies them.
