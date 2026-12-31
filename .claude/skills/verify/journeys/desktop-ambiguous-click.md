# Desktop click over overlapping controls

A coordinate click presses a control by token only when one control sits under
the point. Two differently labelled controls of the same smallest size there,
such as a visible suggestion row over a hidden list in the same window, are
both checked for a payment, and the click is sent by its coordinates. A click
up to 24 points beside a control is checked and sent the same way.

Fake driver, no GUI input (also runs in CI). Build the fixture as in
`desktop-driver-private-channel.md`, then:

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml aim
```

Check `a_click_over_two_different_controls_checks_both` passes with the
other `aim` tests and the run ends `test result: ok`. The same two rows with one
label still press the control by token.
Run `WorkerDrivers.test_a_click_near_or_over_a_payment_button_still_needs_a_card`
to check that a payment button near or under the point still needs a card.

Not covered: a live driver, which needs Accessibility and Screen Recording
for the host, and an approved key press (`press_key` Return) after an action card.
