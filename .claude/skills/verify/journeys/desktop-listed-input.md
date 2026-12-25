# Desktop input tools the bundled driver lists

The driver package can carry a `tools.json`. The app offers those input tools to
desktop workers and sends a listed call to the driver whole. First it finds every
`element_token` in the arguments, nested ones too, and reads the window once. That
read is enough when it shows the whole window, no secure field, and every token is
from the snapshot the worker was last shown. Otherwise the app looks up each token.
One secure field refuses the whole call with `secure_field`; one token that is not
in the window refuses it with `target_unverified`. A call that names no `session`
is checked in the session of the window's last read. A tool that is not listed is
refused with `tool_not_allowed`.

Fake driver, no GUI input. Use macOS with Finder running and Bun 1.5.0. A client calls
the tool the worker is offered; the call passes through the daemon operation and the
embedded Desktop host. From a checkout with its `.git`, so the host knows its commit:

```bash
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-listed-input.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture"
```

Expect exit zero, twenty fields read with a session and sent without one after one
window read, two ordinary fields `sent`, then `secure_field`, `target_unverified`
and `tool_not_allowed`, and `driver_calls=3`. CI also runs the host cases, including
tokens nested deeper, in `packages/desktop/tests/worker-drivers.py`.

Not covered: a live driver that lists a tool.
