# Let a whole-task worker press Submit without a card

Use macOS with Finder running and Bun 1.5.0. A client calls the desktop worker's
own `click` tool. The call passes through the daemon operation, the embedded
Desktop host and its commitment gate to a fake driver, which shows a Submit and
a Delete button on a listed site. The matter was approved as Whole task. Finder
supplies the process and window identity only. No GUI input is sent.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-stated-effect.ts
```

Submit is sent only when the worker states `effect: "continue"`. Without a
stated effect the host asks for a card. Delete asks for a card even when the
worker states `continue`.

Expect exit zero, `sent=1 refused=2` and `driver_clicks=1`.

Run it on `dev` from before this change: the tool drops the stated effect, so
the last click is refused with `action_needs_card` and the script fails.
