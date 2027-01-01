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
`action_needs_card`. The setting “Neo pays after the user approves” alone changes
nothing. An approved card without payment facts cannot authorize a payment.
A later decline keeps payments held. Check [payment delivery](payment-wait.md)
for matching and changed payment facts.

Expect exit zero, `sent=14 refused=20` and `driver_clicks=14`.
