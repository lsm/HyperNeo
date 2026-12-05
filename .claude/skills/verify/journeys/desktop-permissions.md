# Desktop permissions when needed

Use a release bundle: debug builds resolve the permission page against the
development server, which does not serve the bundled setup assets. The setup
window is disabled in debug builds until those assets are available there.

On a macOS test host with a display, build a fresh desktop bundle from this
checkout after the resource check. Use Bun 1.4.4 and run one build at a time.
Start the bundle with `NODE_ENV=test`, a fresh HOME, data directory and DB, and
no provider keys. Confirm port 9283 is free first. Do not attach to a human's
running daemon. The release asset check can run without a display:

```bash
cargo test --release --manifest-path packages/desktop/src-tauri/Cargo.toml \
  --lib --features tauri/custom-protocol \
  permissions_page::tests::release_bundle_contains_the_permissions_page_at_its_window_url
cargo test --release --manifest-path packages/desktop/src-tauri/Cargo.toml \
  --lib --features tauri/custom-protocol \
  desktop_permissions::tests::settings_opener_is_reaped_after_exit
```

It checks the embedded page and script at the window URL and rejects the extra
`loading/` prefix. The second test checks that the settings opener is reaped.
These checks do not prove that a webview renders.

On first launch with a fresh data directory, confirm Set up desktop control
opens. On a test account, confirm it enables each missing step in order and
keeps completed checks visible:

1. Open Accessibility and turn on HyperNeo.
2. Open Screen Recording and turn on HyperNeo. Follow any macOS relaunch prompt.
3. Install the Locked Use plugin through the admin prompt. Cancel once and confirm
   the two remaining buttons stay disabled. Only the owner enters the password.
4. Open Accessibility and turn on HyperNeo Locked Use.
5. Open Input Monitoring and turn on HyperNeo Locked Use.

Check the all-granted state on a signed build with the real plugin and all four
grants already in place. Capture just the setup window with all five checks in
view. Run the guardian check with the isolated Desktop process PID:

```bash
bash .claude/skills/verify/desktop-setup-guardian-check.sh "$DESKTOP_PID" polling
```

After clicking Done, rerun with `idle` and expect zero status children. Reopen
the guide from **Set up desktop control…** in the menu bar and confirm polling
resumes. Repeat the idle check after closing with the red window button.
Relaunch with the same data directory and confirm the guide stays closed until
opened from the menu.

On a test account
with Locked Use absent, **Skip Locked Use** becomes available once both HyperNeo
grants are present. Confirm it closes the guide and desktop calls work unlocked.

With either HyperNeo permission absent, approve a desktop-enabled todo and
invoke `desktop.call` as its worker. Confirm the guide appears and the call is
refused without dispatch. While the guide is visible, switch to another app
and repeat the call. Confirm the guide does not steal focus. Run the guardian
check with `idle` while one of the two HyperNeo grants is missing.

With both permissions granted, retry `desktop.call` as the opted-in worker
against a test-owned app, allowing the requested app access in the owner dialog.
Use `get_window_state` for the test app and confirm the reply reports `ok: true`,
`decision: allowed`, and `dispatched: true`, with the expected window state.
Confirm the permissions window does not reopen and capture screenshots for
review. Do not change permission settings on another person's account to create
these states.

For Locked Use failure replies, build the isolated macOS host fixture from the
candidate checkout and sign a disposable copy with the Developer ID identity.
Run the control-socket cases against the signed copy:

```bash
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
  --bin desktop-driver-fixture -- --cfg test
cp packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture "$RUN/host"
codesign --force --options runtime --identifier io.hyperneo.app \
  --sign "$APPLE_SIGNING_IDENTITY" "$RUN/host"
codesign --verify --strict "$RUN/host"
python3 packages/desktop/tests/worker-drivers.py "$RUN/host" -v -k test_locked_use_
```

The real Desktop dispatch code receives simulated guardian replies. Confirm the
worker sees the first missing setup step and Desktop requests the setup window.
Unrelated refusals still return `screen_locked` without requesting the window.
Both refuse input. The fixture changes no privacy grants, plugin installation
or lock state.

On an attended test account with both HyperNeo grants and the setup window
dismissed, repeat a worker call with the Mac locked and one Locked Use prerequisite
missing. Check the worker's refusal, unlock manually and confirm the setup window
opens and shows the missing step. Repeat with the window visible and another app in
front to check that the refusal does not raise it.

Close the owned app and stop its owned sidecar. Report missing display access,
permission states, successful dispatch or screenshots as unverified; a successful
build is not UI proof. The web component test exercises the buttons and status
update without opening System Settings.
