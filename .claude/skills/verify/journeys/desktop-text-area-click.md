# Click a point in a plain text view

macOS answers `kAXErrorFailure` when another process reads the description of an
unnamed text view, such as a TextEdit document. The host must still send a
coordinate click there, and keep refusing a control whose name it cannot read.

Use an unlocked Mac where the terminal has Accessibility access. The script opens
its own TextEdit instance on a temporary note and quits it. The host reads that
real window; the driver is fake, so no input reaches it. The driver's read lists no
control under the point, so only the host's own read can allow the click. CI runs
the same script.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-text-area-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture"
```

Expect exit zero and `text_area_click=dispatched driver_clicks=1`. Before the fix
the click ends `refused` with `target_unverified` and `dispatched: false`.

On a locked screen, or without Accessibility access, the host finds no control and
the run fails with `action_needs_card`.
