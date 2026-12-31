# Desktop click on a target out of view

A click by token, or a coordinate click aimed at a control, presses it only when
the control's centre lies in the window and in every web area, scroll area,
list, table or outline above it in the read. A suggestion scrolled out of its
popup is still pressed when it has `AXPress`, because the driver presses it by
name. Any other press lands on a position, so it is refused with
`target_not_visible`; the worker scrolls and reads again.

Fake driver, no GUI input (also runs in CI). Build the fixture as in
`desktop-driver-private-channel.md`, then:

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml aim
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_a_suggestion_clipped_by_its_popup_is_not_pressed
```

Check `a_row_clipped_by_its_popup_or_the_window_is_not_visible` passes, and the
script prints `visible=sent clipped_by_position=refused
clipped_by_name=sent` and ends `OK`. When `CARGO_TARGET_DIR` is set, pass the
fixture from there.

Not covered: an unnamed scroll area or a CSS overflow group, which the driver's
read leaves out, and a live driver, which needs Accessibility and Screen
Recording for the host.
