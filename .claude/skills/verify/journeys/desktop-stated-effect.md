# Let a worker press Submit without a card

Use macOS with Finder running and Bun 1.5.0. A client calls the desktop worker's
own `click` tool. The call passes through the daemon operation, the embedded
Desktop host and its commitment gate to a fake driver, which shows a Submit and
a Delete button. Finder supplies the process and window identity only. No GUI input is sent.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-stated-effect.ts
```

Submit is sent unless the worker states that it pays, sends, deletes or changes an
account. Delete asks for a card even when the worker states `continue`.
A window read is sent whatever effect the worker states.

Expect exit zero, `sent=2 refused=2` and `driver_clicks=2`.
