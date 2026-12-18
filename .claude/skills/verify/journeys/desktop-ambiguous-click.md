# Desktop click over overlapping controls

A coordinate click presses a control by token only when one control sits under
the point. Two differently labelled controls of the same smallest size there,
such as a visible suggestion row over a hidden list in the same window, are
ambiguous: the host refuses with `ambiguous_target` and sends nothing.

Fake driver, no GUI input (also runs in CI). Build the fixture as in
`desktop-driver-private-channel.md`, then:

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml aim
```

Check `a_click_over_two_different_controls_presses_neither` passes with the
other `aim` tests and the run ends `test result: ok`. The same two rows with one
label still press the control by token.

Not covered: a live driver, which needs Accessibility and Screen Recording
for the host, and an approved key press (`press_key` Return) after an action card.
