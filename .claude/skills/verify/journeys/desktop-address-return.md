# Open an address without an approval card

Use an unlocked Mac where the terminal has Accessibility access and nobody is
typing, such as a GitHub `macos-26` runner. Chrome must not be running and opens
in the account's own profile; Safari uses the account's profile too. The script
runs the Desktop host and a real driver against a real browser. The page is
local and shows a saved card, so Return in one of its fields needs an `unclear` card.

The release driver only serves the signed app. Build the standalone one from the
revision in the desktop Cargo manifest, as in [desktop transport](desktop-transport.md),
and set `DRIVER` to it. Run once each for `chrome`, `firefox` and `safari`:

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-address-return.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    chrome "$DRIVER"
```

Expect exit zero. Return on the address field, Return without a token, an address
without a scheme and an address typed with a line break each load their page. A
`javascript:` address typed with a line break, Return in the page's own field and
page text with a line break each end in `action_needs_card`, and the page's form
is never submitted.

On `dev` from before this change, Chrome refuses Return on the field and the
address typed with a line break, Firefox refuses every address, and Safari refuses
the address typed with a line break.
