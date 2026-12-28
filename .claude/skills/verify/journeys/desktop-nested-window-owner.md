# Read a window owned by a nested executable

Run on a Mac with Finder running. The fixture signs three temporary bundles
and starts a nested executable distinct from the declared launcher. The
embedded host uses a test trust requirement and team ID for the ad hoc fixture.
The fake driver reports a window for each real PID and the host applies the
normal todo scope.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
  --bin desktop-driver-fixture -- --cfg test
python3 packages/desktop/tests/worker-drivers.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  WorkerDrivers.test_nested_window_owner_requires_a_matching_seal_and_todo_scope
```

Expect exit zero and three `nested_window_case` lines. The signed launcher and
nested process share one identity. Only the approved, CDHash-sealed window
appears in the list. With the app outside the todo's scope, the window is absent
and a PID-specific list request is refused. A resource-only seal and an
executable replaced with one of the same identity both leave the window
unverified. Before the fix, the sealed case fails with `target_unverified`.
