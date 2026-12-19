# Remember a payment method for the matter

Use macOS with Finder running and Bun 1.5.0. The daemon's shared dispatch
function drives the embedded Desktop host and a fake driver; an in-memory
database holds two matters. Finder supplies the process and window identity
only. No GUI input is sent.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-payment-seen.ts
```

The host lists `paymentSeen`. A read of a page without a payment method reports
nothing. A read that shows a card number field reports `payment_seen`, and the
matter's Finder entry records `paymentSeen: true`. A later click in the same
matter still reports it. A read in the second matter reports nothing and records
nothing.

Expect exit zero, `reported=true` on the card field and the later click, `sent=1`
and `driver_clicks=1`.

Run the same proof on `dev` from before this change: the host lists no
`paymentSeen` feature and the daemon has no `desktopPayment`, so the script stops
before the first read.
