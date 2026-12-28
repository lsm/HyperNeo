# Let a worker continue without a card

Use macOS with Finder running and Bun 1.5.0. A client calls the desktop worker's
own `click` tool. The call passes through the daemon operation, the embedded
Desktop host and its commitment gate to a fake driver that shows buttons and
checkboxes. Finder supplies the process and window identity only. No GUI input is sent.

```sh
HYPERNEO_BUILD_COMMIT="$(git rev-parse HEAD)" \
  cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-stated-effect.ts
```

An ordinary Continue is sent unless the worker states a committing effect. A
window read is sent whatever effect the worker states. The same run covers the
[submission card journey](desktop-terms-confirmation.md).

Expect exit zero, `sent=8 refused=15` and `driver_clicks=8`.
