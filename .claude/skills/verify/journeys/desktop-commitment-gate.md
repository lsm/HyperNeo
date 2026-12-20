# Stop a button that may commit until its card is approved

Use macOS with Finder running and Bun 1.5.0. The daemon's dispatch and card
functions drive the embedded Desktop host and a fake driver that shows a
"Confirm" button. Finder supplies the process and window identity only. No GUI
input is sent.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-commitment-gate.ts
```

The host lists `commitmentGate`. "Confirm" stated as `continue` needs a `step`
card, stated as `payment` a payment card, and beside a saved card an `unclear`
one, also on a later page that no longer shows the saved card. Each refusal
names the card, and the audit record keeps the stated effect. An approved
`unclear` card is sent while the page shows the same payment facts, and refused
as `payment_changed` after the amount changed. A `step` card does not cover that
button. An `account` card states its effect, so it does. When the human makes
the payment, an `unclear` card is refused before any window read.

Expect exit zero, `sent=3 refused=6` and `driver_clicks=3`.

For the `unclear` card in the browser, see [the payment card](desktop-payment-card.md).

On `dev` from before this change the host lists no `commitmentGate` feature, so
the script stops before the first press.
