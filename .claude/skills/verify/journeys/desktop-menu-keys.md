# Keypad Enter on a background menu

Run the [background window journey](desktop-delivery-mode.md#keys-for-a-window-behind).
With a person present and a menu open, each of `numpad_enter`, `KP-Enter`
and `NumPad Enter` must return `menu_key_requires_front` with
`dispatched: false`. The driver log must show neither a raise nor a key press.

## Interrupted key delivery

Build the [driver fixture](desktop-driver-private-channel.md) and run these
worker calls with the fake driver.

```bash
python3 packages/desktop/tests/worker-drivers.py \
  "$CARGO_TARGET_DIR/debug/desktop-driver-fixture" \
  WorkerDrivers.test_a_stop_during_the_focus_read_prevents_the_raise \
  WorkerDrivers.test_a_late_key_preflight_retires_the_driver \
  WorkerDrivers.test_raise_requires_an_idle_granted_window_and_reports_exact_focus
```

A stop during the focus read must leave both the raise and key out of the log.
A late or mismatched raise or window listing must leave the driver dead and
the key unsent. An unrelated obstruction must leave the raise unverified.

On a Mac with a disposable Safari window, open the autofill menu and leave
the Mac idle. Raise the window through Desktop. When the driver reports an
obstruction, only a focused menu or menu item owned by the target and mapped
to that exact covering window can confirm the raise. Stop before submitting.

## Focus after activation

Run `WorkerDrivers.test_a_raise_changes_the_key_target_before_dispatch`
with the same fixture. When activation restores a secure field, focuses a
payment button or changes the checked revision, expect `secure_field`,
`action_needs_card` or `stale_revision` respectively. No key may reach the
driver. The background window journey also checks an open popup as wide as
the window and one wider than it. Both must block Down while a person is present.
