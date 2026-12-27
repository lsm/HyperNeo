# A panel above the frontmost window

Build the [private channel fixture](desktop-driver-private-channel.md) on a Mac.
Run the host with its fake driver. No real input is sent.

```sh
python3 packages/desktop/tests/worker-drivers.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  WorkerDrivers.test_a_modal_panel_blocks_only_the_covered_point \
  WorkerDrivers.test_a_browser_button_without_a_press_is_not_clicked_in_the_background \
  WorkerDrivers.test_a_person_back_during_the_window_listing_keeps_the_background_result
```

Require exit 0, three passes and `covered_retries=0 clear_retries=1 panel_details=0`.
The refusal must mention a panel in the text and structured hint without naming
the other window. Only a separate request at a clear point may retry.

For the [live launcher check](desktop-epic-input.md), a verified raise can
still leave a modal panel above the field. Stop on a panel hint and report
it to Neo for human help. Once clear, capture again and confirm a visible
caret before any text input. Keep credentials out of this check.
