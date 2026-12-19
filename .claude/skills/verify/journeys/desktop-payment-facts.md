# Send an approved payment only while the page still shows it

Use macOS with Finder running and Bun 1.5.0. The daemon's dispatch function
drives the embedded Desktop host and a fake driver that shows a page with an
amount due. Finder supplies the process and window identity only. No GUI input
is sent. The script adds the payment facts to the request itself; for the daemon's
own card, see [the payment card](desktop-payment-card.md).

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-payment-facts.ts
```

The host lists `paymentFacts`. An approved click whose page still shows the
approved address, button and amount is sent, also when other text changed. The
amount due changes before the press, or the request names another payee or
address: expect no input and `payment_changed`.

Expect exit zero, `sent=2 refused=3` and `driver_clicks=2`.

Run the same proof on `dev` from before this change: the host lists no
`paymentFacts` feature, so the script stops before the first read.
