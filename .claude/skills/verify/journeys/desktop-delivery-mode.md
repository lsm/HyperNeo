# Desktop delivery mode

The model cannot choose foreground input. The desktop catalog has no
`delivery_mode`, so a call that sends one gets `invalid_arguments` before
dispatch:

```bash
cd packages/daemon && bunx vitest run tests/unit/1-core/desktop/mcp-proxy.test.ts
```

The host starts pointer and keyboard actions with `delivery_mode:"background"`.
After five idle seconds, the host may retry once if the driver explicitly
refused the action and recommended foreground delivery. A suspected no-op
or an unverifiable result may mean input already reached the app. Neither
permits a retry, even with `repeatable: true`. The host removes the flag
before dispatch. Approval cards reject it. An approved input gets the same one
foreground retry after a refusal, without a second card check, unless the
window changed since approval.

Follow the [desktop copy journey](desktop-copy.md) to check clipboard evidence
when the driver cannot verify a Chromium button press.

Foreground advice becomes
"Check the window for the expected change before repeating the action."
A worker reply strips unsupported advice from structured text as well as the
visible message. Suggested calls omit `delivery_mode`.
A refusal that stays in the background says HyperNeo did not bring the window
forward. The retry still needs time left on the call deadline.

Fake driver, no GUI input (also runs in CI). Build the fixture as in
`desktop-driver-private-channel.md`, then:

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml delivery
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_host_chooses_the_delivery_mode \
  WorkerDrivers.test_an_approved_input_retries_in_the_foreground \
  WorkerDrivers.test_an_approved_input_is_not_retried_after_the_window_changed \
  WorkerDrivers.test_an_uncertain_chromium_key_is_never_replayed \
  WorkerDrivers.test_a_stopped_turn_never_retries_in_the_foreground \
  WorkerDrivers.test_foreground_calls_on_different_apps_take_turns
```

The host holds the input lock through the background attempt and any
foreground retry. A stop, shutdown, unconfirmed driver exit or returning
person prevents the retry. Check for these lines and a final `OK`.

```text
stopped_turn=no_foreground_retry
approved_input=foreground_retry
approved_input=stale_window_not_retried
delivery=host_chosen missed_hint=reworded foreground=refusal_while_away returned=stayed_background
chromium_key=no_retry native_key=background present=background no_window=background
foreground=serialized
```

The fake driver returns `{target: "foreground", reason}` for escalation.
The fixture stands in for idle time with `fixture_away`
(a flag, or a file that the fake driver deletes during the background attempt).
The release host reads the HID idle time instead.

## Focus-gated web button on a laptop

Use an unlocked Mac with Firefox and the Developer ID Application identity
used by the private-channel journey. The signed driver needs Accessibility and
Screen Recording. Run while nobody is using the Mac. The helper uses a fresh
Firefox profile and a loopback page, and closes the browser it started.

```bash
bash .claude/skills/verify/resource-check.sh && \
  cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test
APPLE_SIGNING_IDENTITY="$SIGNING_IDENTITY" \
  python3 .claude/skills/verify/desktop-press-retry.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  "$DRIVER_ARCHIVE" "$RUN/evidence" 0
```

Use the pinned archive named in `packages/desktop/prepare-cua-driver.sh`.
The helper uses the real HID idle time. It reads the button in its own Firefox
window and switches focus to Finder before pressing the button once through
the host. The page increments only when focused. Confirm `Press count: 0`
in both screenshots and `suspected_noop` in `click.json`. A missing
screenshot or locked screen stops the journey.

For the key path, use a local page in a Chrome window opened by `open_tab`.
Give the page a focus-gated key handler that sets a visible status on Return.
Read the window before switching focus to a disposable blank window. After
five idle seconds, send Return through `press_key` with the observed window
ID and `repeatable: true`. For an unverifiable background result, confirm
the host leaves focus in the blank window and the page status stays unchanged.
Retain the reply and both screenshots.

## Window reads and clicks

The host leaves the element limit and browser toolbar rows alone. Check that
direct hits bind to the checked control. After a frame read, the host refuses an
unapproved near miss without dispatching it. A nearby sensitive control can still
require approval.

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml aim
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_a_click_beside_a_control_is_refused_after_a_frame \
  WorkerDrivers.test_a_click_binds_controls_and_preserves_field_coordinates \
  WorkerDrivers.test_a_browser_button_without_a_press_is_not_clicked_in_the_background \
  WorkerDrivers.test_a_stop_during_the_aim_read_sends_no_click \
  WorkerDrivers.test_a_person_back_during_the_window_listing_keeps_the_background_result
```

Pass prints `near_miss=refused approved_click=unchanged far_click=unchanged aim_reads=2`,
`on_control=bound in_field=unchanged`,
`pressless_toolbar_button=kept_behind covered_and_away=kept_behind away=foreground` and
`stop_during_aim_read=no_click` and
`person_back_during_window_listing=no_foreground_retry`, then `OK`. A stop or shutdown that arrives
while the host reads the controls returns `turn_stopped` or
`desktop_shutting_down`, and the click is never sent.

Live check, on a Mac running a signed HyperNeo Desktop with a worker allowed
to use Safari: put a TextEdit window over Safari and have the worker click a
page link, the address field and Back by coordinates. Safari must stay
behind TextEdit after each click, and each click must still take effect. While
you use the Mac, and also after 5 seconds without input, a coordinate click on
the 1Password toolbar button under TextEdit must leave Safari behind TextEdit
and return the no-accessibility-press refusal. Then move TextEdit off the
button and leave the Mac for 5 seconds: the same click must go through in the
foreground and open the 1Password menu. If it is refused instead, the
`list_windows` fields differ from what the host reads, and every covered-point
check refuses.

## Reads of a hidden window

The default read leaves hidden windows behind. For the following checks enable
`raise-hidden.on` in the desktop data directory. Firefox stops painting while other windows cover all of it, so a background
read keeps returning the same frame and `ui_tree_revision`. Before a
`get_window_state`, while nobody is at the Mac, the host lists windows and,
when the window sits on another desktop or layer-0 windows above it
cover the whole window, calls the driver's `bring_to_front` for that window,
then reads. The input lock covers the listing, raise and read. A partly
visible window, unknown stacking or bounds, or a person at the Mac when
the host rechecks idle time leaves the window behind.

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml aim
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_a_hidden_window_comes_forward_before_a_read_only_while_away
```

Pass prints `hidden_and_away=raised_then_read person_present=read_behind
partly_visible=read_behind other_space_and_away=raised_then_read`, then `OK`.
For a real window on another desktop, see `desktop-off-space-window.md`.

Live check, on a Mac running a signed HyperNeo Desktop with a worker allowed
to use Firefox: cover Firefox completely with another app's window, switch its
tab from the worker, and leave the Mac for 5 seconds: the next read must bring
Firefox forward and show the new tab. While you use the Mac, the read must
leave Firefox behind.

## Hints for tools the worker does not have

The driver's hints name tools HyperNeo does not expose, such as `run_steps`,
`set_config` and `verify_state`. The host drops those sentences from action
results and from every result's `hint` and `suggestion`, and drops a
`next_call` for such a tool. Window reads keep their tree text.

```bash
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_hints_name_only_tools_the_worker_has
```

Pass prints `run_steps_hints=dropped`, then `OK`.

## Keys for a window behind

A background key moves the app's key focus to its window and back, which closes
a menu that window has open. Before `press_key`, while nobody is at the Mac, the
host brings the window to the front and leaves it there. With a person at the
Mac the window stays behind. An arrow, Return or Space is then refused with
`menu_key_requires_front` if the window has a menu open. Other keys still go in
the background. For an obstructed raise, check [menu ownership and interrupted delivery](desktop-menu-keys.md#interrupted-key-delivery).

```bash
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_a_key_brings_its_window_forward_only_while_away
```

On a real Mac, open two Safari login windows with a saved password. Open the
password menu in the one behind and press Down there. The window must come
forward with the first row selected.
