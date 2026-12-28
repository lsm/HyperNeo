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

Terms, Submit, Send, Delete and Cancel order are sent whatever effect the worker
states. While the human pays, an input that pays is refused with
`action_needs_card`. After the payment setting changes to “Neo pays after the
user approves”, the same inputs are sent, including a Confirm on a page that
quotes a total.

Expect exit zero, `sent=18 refused=4` and `driver_clicks=18`.
