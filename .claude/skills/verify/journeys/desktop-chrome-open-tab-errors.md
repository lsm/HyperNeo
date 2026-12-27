# Check Chrome open-tab errors

On a Mac with a Finder window, build the embedded Desktop host with the
fixture Apple Event sender. Set `CARGO_TARGET_DIR` to a disposable build
directory and `FIXTURE_TMPDIR` to a short disposable path for the control socket.

```bash
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
  --bin desktop-driver-fixture -- --cfg test
python3 packages/desktop/tests/worker-drivers.py \
  "$CARGO_TARGET_DIR/debug/desktop-driver-fixture" \
  WorkerDrivers.test_open_tab_reports_apple_event_failure \
  WorkerDrivers.test_open_tab_leases_the_created_window_until_todo_end
```

Expect two passing cases. The failure case dispatches three calls and checks
the worker reply for the stage, OSStatus, and elapsed milliseconds. Window
creation times out with `open_tab_timeout`, reading the tab ID fails with
`open_tab_failed`, and automation denial returns `automation_not_allowed`.
Check that no failed call records a tab and that the successful call still
records and leases the returned window.

The fixture substitutes Apple Event responses. It uses no Chrome profile and
does not exercise live Automation permission prompts.
