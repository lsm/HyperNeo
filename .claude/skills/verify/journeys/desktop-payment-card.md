# Show and send the checked payment on a payment card

Use macOS with Finder running, Bun 1.5.0, Playwright in `NODE_PATH` and
`VERIFY_BROWSER` set if needed. An isolated daemon with a paired browser drives
the embedded Desktop host and a fake driver that shows a page with an amount
due. Finder supplies the process and window identity only. No GUI input is sent
and no provider or model port is used.

```sh
(cd packages/web && bunx vite build --outDir "$VERIFY_WEB_DIST" --emptyOutDir) &&
  HYPERNEO_BUILD_COMMIT="$(git rev-parse HEAD)" \
  cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-payment-card.ts
```

Set `VERIFY_WEB_DIST` and `EVIDENCE` to absolute folders outside the checkout.

While the human presses the last button (`payment: fillStop`), a payment card is
refused as `payment_left_to_human`. The script then sets `payment: confirmed`.

A payment card that states an amount the page does not show, or a method that is
not the selected one, opens no card. The worker then presses the button, is
refused with `action_needs_card`, and calls `ask_permission` with one line. The
request carries the refused press and the amount read from the page. Its one
card also names the invoice and three checked terms and consents. When the amount due changes while a card is open, that card
closes by itself. With the amount on the page, the card shows the site,
amount, payee and method. Approve it in the browser after other text on the page
changed: the input is sent. Approve a second card after the amount due changed:
nothing is sent and the card ends as `payment_changed`. Approve a third after a
text field's value changed: nothing is sent. With payment removed, the invoice
submission card shows the submission heading and can send one mock click.

Expect exit zero, `terms_checked=3 checkbox_cards=0`, `submit_cards=1`, `sent=5`
and `driver_clicks=5`. Keep the `payment-card-*.png`
screenshots from `EVIDENCE`.
