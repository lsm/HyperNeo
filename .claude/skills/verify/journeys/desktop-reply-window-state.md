# Send an input with the window state the last reply returned

A driver may answer an input with `structuredContent.window_state`: the
`window_id`, the `snapshot_id`, a new `ui_tree_revision` when the window changed,
and the window's rows in `text`. The host treats it as a window read.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test
python3 packages/desktop/tests/worker-drivers.py \
    packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
    WorkerDrivers.test_an_input_can_carry_the_window_state_the_last_input_returned
```

Expect `returned_state=sent earlier_read=refused`: an input with the returned
revision is sent, one with the revision from before it is `stale_revision`, and
the rows reach the worker unedited. On `dev` from before this change the first of
these inputs is refused.
