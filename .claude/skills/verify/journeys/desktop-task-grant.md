# Fill in only the listed sites of a whole-task grant

Use macOS with Finder running and Bun 1.5.0. The daemon's dispatch function
drives the embedded Desktop host and a fake driver that shows a page on a listed
origin, two buttons from another origin, a card field in a payment company's
frame and the popup of a browser extension. Finder stands in for the browser and supplies the process and window
identity only. No GUI input is sent. The script adds `taskGrant` to the request
itself; the daemon does not send it yet.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-task-grant.ts
```

The host lists `taskGrant`. Any site may be looked at: a click on the listed
origin, an ordinary button on another origin and an arrow key are sent. Filling
in or submitting needs a listed origin: a "Submit" on another origin and text
typed into the payment frame's focused field are refused as `site_not_approved`.
Choosing in a dropdown there, by click or arrow key, is refused too, and so is "Log out" or a button without a name; Tab is sent. With an
unknown focus an arrow key is sent only when the whole page was read and holds no such control.
A focus on that field, which sends no click, is sent on any page. When no control has focus, typed text is sent if every frame and
control is listed and returns `focus_unknown` if one is not. A click in the extension's popup is sent because the
listed page shows it; the same popup in a frame the page made itself is refused. Without `taskGrant` the "Submit" is
sent, as step by step. A listed site covers its domain: "Submit" on a
subdomain is sent, and one on another owner's `github.io` host is refused. An approved payment
card adds only the origin of the page it was approved on: its press there is sent, and a press on
a subdomain or a third origin is refused.

Expect exit zero, `sent=8 refused=16` (clicks sent, inputs refused) and
`driver_clicks=8`.

Run the same proof on `dev` from before this change: the host lists no
`taskGrant` feature, so the script stops before the first input.

On `dev` from before any site could be looked at, the script stops at the
ordinary button on another site.

On `dev` from before a site covered its domain, the script stops at the
submit on a subdomain.

On `dev` from before extension popups were allowed, the script stops at the
extension's popup, which is refused as `site_not_approved`.
