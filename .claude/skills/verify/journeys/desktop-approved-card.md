# Approve a step, delete or account card while other text changes

Use macOS with Finder running and Bun 1.5.0. The daemon's approval code drives
the embedded Desktop host and a fake driver. Finder supplies the process and
window identity only. No GUI input is sent.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-approved-card.ts
```

Each of a step, an account and a delete card is approved five times. Text
outside the button's section differs when the card was made, or changes just
before the press: expect the input sent. A field value changes before the press:
expect it sent for the step card only. The text beside the button differs at
either time: expect no input.

The same fifteen approvals then run on a page with a second button of the same
role and label beside other text. Expect the same results.

Expect exit zero, `sent=14 refused=16` and `driver_clicks=14`.

Run the same proof on `dev` from before this change: it fails on the first
case with `context_changed`, and the host refuses the second with
`stale_revision`.
