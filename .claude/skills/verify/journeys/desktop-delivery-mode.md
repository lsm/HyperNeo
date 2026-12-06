# Desktop delivery mode

The model cannot choose foreground input. The desktop catalog has no
`delivery_mode`, so a call that sends one gets `invalid_arguments` before
dispatch:

```bash
cd packages/daemon && bunx vitest run tests/unit/1-core/desktop/mcp-proxy.test.ts
```

The host starts pointer and keyboard actions with `delivery_mode:"background"`.
After five seconds without keyboard or mouse input, it can retry once if the
driver recommends foreground delivery for a refusal, a suspected no-op on
an accessibility press, or an unverifiable Chromium or Electron key sent to
a verified window. Retrying a press or key with an uncertain outcome requires
`repeatable: true`. Use it only if sending the action twice has the same
effect as sending it once. The host consumes the flag before dispatch.
Approval cards reject it.

An unverifiable Chromium element press with a `copy_step` and `repeatable: true`
can also retry once after five idle seconds if the clipboard count is
unchanged. When the driver names an escalation route, it must be foreground.
Follow the [desktop copy journey](desktop-copy.md) to verify the retry and
clipboard change.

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
  WorkerDrivers.test_a_chromium_key_retries_once_for_a_verified_window_while_away \
  WorkerDrivers.test_a_stopped_turn_never_retries_in_the_foreground \
  WorkerDrivers.test_foreground_calls_on_different_apps_take_turns
```

A turn stopped, or an app shutting down, while the background attempt runs
keeps the background result: the stop wins over the foreground lock, and the
retry checks the stop, shutdown and unconfirmed-driver state after the lock.
Pass prints `stopped_turn=no_foreground_retry`.

Pass prints `delivery=host_chosen missed_hint=reworded
foreground=refusal_or_missed_press_while_away returned=stayed_background` and
`chromium_key=one_foreground_retry native_key=background present=background no_window=background`
and `foreground=serialized`, then `OK`. The host checks idle time again just before
a foreground retry, so a person who came back while the call waited keeps
background input. The foreground lock is taken only for that retry, so a
worker whose action goes in the background never waits for it. The fake driver
returns the 0.67 contract escalation, `{target: "foreground", reason}`. The fixture stands in for idle time with `fixture_away`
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
  "$DRIVER_ARCHIVE" "$RUN/evidence" 1
```

Use the pinned archive named in `packages/desktop/prepare-cua-driver.sh`.
The helper uses the real HID idle time. It reads the button in its own Firefox
window and switches focus to Finder before pressing the button once through
the host. The page increments only when focused. Pass shows `Press count: 0`
before and `Press count: 1` after, with foreground delivery in `click.json`.
Inspect `before.png` and `after.png` for the visible counter. Passing `0` as
the last argument checks the original failure, a `suspected_noop` with the
counter still at zero. A missing screenshot or locked screen stops the journey.

For the key path, use a local page in a Chrome window opened by `open_tab`.
Give the page a focus-gated key handler that sets a visible status on Return.
Read the window before switching focus away. After five idle seconds, send
Return through `press_key` with the observed window ID and `repeatable: true`.
The status must change. Read the window again and retain the reply and both
screenshots. Check the reply for unsupported foreground advice and arguments.

## Safari window reads

A Safari `get_window_state` without `max_elements` asks the driver for 600
elements instead of 250, so the page is not cut off. The host removes the menu
bar, window buttons and Safari's own toolbar buttons from the tree text. It
keeps the tabs, Back, the address field and extension buttons such as
1Password, and the 1Password popup read. A `since` diff read is not trimmed:
its `+`/`~` rows carry no parent, so the host cannot tell chrome rows from page
rows there. Window reads keep the driver's own hints; only actions get the
reworded foreground hint. The fixture `safari-repository-access.md` is a real,
anonymized read of a page that hit the 250 limit.

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml reads
```

Pass shows four `reads::tests` passing: the real read keeps every page row,
the toolbar, Back, 1Password, the address field and the tabs.

## Clicks on or beside a control

The driver sends a coordinate `click` as pointer events, and those raise a
background Safari window over the person's work. Accessibility presses do not.
So the host sends a coordinate click without pointer events when it can:

- On a button, radio button, checkbox, link or popup button, including
  Safari's toolbar, tabs and extension buttons such as 1Password: pressed by
  element token. The smallest control or field under the point decides, so
  a search field's clear button is pressed, not the field.
- Inside a text field, text area, combo box or search field, such as Safari's
  address field: sent with `action:focus` at the same point, which sets
  keyboard focus without a mouse event. A click that names its own `action`
  or a right or middle button keeps its pointer events there.
- On a browser toolbar button that lists no `AXPress`, such as 1Password or
  Downloads in Safari: any click raises the browser, so the host sends
  nothing and returns a refusal that says the button has no accessibility
  press. As with a driver refusal, it is sent in the foreground only while
  nobody is at the Mac, and never when another app's window lies over the
  click point (from `list_windows` `z_index` and `bounds`; unknown stacking
  counts as covered).
- Within 24 points of a page control, but not on a control or field: pressed
  by element token. A click beside a browser's own toolbar or tabs (elements
  without `in_web_content` in a web window) or beside a window's close,
  minimize or zoom button keeps its coordinates.

A click on a slider, a click far from any control, a click before any read
and a click after the window moved or resized since the worker's screenshot
keep their coordinates. The host remembers each window's screenshot frame from
the worker's reads, reads the window's controls in its own driver session
(`hyperneo-aim`, so the worker's tokens stay valid), and sends the click with
that session's token.

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml aim
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_a_click_beside_a_control_presses_it \
  WorkerDrivers.test_a_click_on_a_control_or_field_sends_no_pointer_events \
  WorkerDrivers.test_a_browser_button_without_a_press_is_not_clicked_in_the_background \
  WorkerDrivers.test_a_stop_during_the_aim_read_sends_no_click \
  WorkerDrivers.test_a_person_back_during_the_window_listing_keeps_the_background_result
```

Pass prints `near_miss=pressed_by_token far_click=unchanged`,
`on_control=pressed_by_token in_field=focused`,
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

Firefox stops painting while other windows cover all of it, so a background
read keeps returning the same frame and `ui_tree_revision`. Before a
`get_window_state`, while nobody is at the Mac, the host lists windows and,
when the window sits on another desktop or other apps' layer-0 windows above it
cover the whole window, takes the
foreground lock and calls the driver's `bring_to_front` for that window, then
reads. A partly visible window, unknown stacking or bounds, or a person at the
Mac (checked again after the lock) leaves the window behind.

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
