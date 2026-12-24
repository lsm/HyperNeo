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

The host lists `commitmentGate`. "Confirm" needs a `step` card when the call
states `continue` or no effect at all, stated as `payment` a payment card, and beside a saved card an `unclear`
one, also on a later page that no longer shows the saved card. Each refusal
names the card, and the audit record keeps the stated effect. The button's label
is page text, so neither the reply nor the audit record keeps it; the first press
uses a button that shows a made-up key. An approved
`unclear` card is sent while the page shows the same payment facts, and refused
as `payment_changed` after the amount changed. A `step` card does not cover that
button. An `account` card states its effect, so it does. When the human makes
the payment, an `unclear` card is refused before any window read.

Expect exit zero, `sent=3 refused=8` and `driver_clicks=3`.

The gate is the only check, so it also judges what macOS reports for the input.
Run the host test for menu items, clicks beside a control or on nothing, an
overlay the read does not show, Return or Space without a focused element, and
a default button or an element under the point that cannot be read:

```sh
python3 packages/desktop/tests/worker-drivers.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  WorkerDrivers.test_sensitive_input_needs_a_card
```

Expect `sensitive_inputs_refused=16 ordinary_inputs_dispatched=5
approved_inputs_dispatched=2`.

For the `unclear` card in the browser, see [the payment card](desktop-payment-card.md).

On `dev` from before this change the host lists no `commitmentGate` feature, so
the script stops before the first press.
