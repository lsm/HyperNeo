# Act only on the listed sites of a whole-task grant

Use macOS with Finder running and Bun 1.5.0. The daemon's dispatch function
drives the embedded Desktop host and a fake driver that shows a page on a listed
origin, a button from another origin and a card field in a payment company's
frame. Finder stands in for the browser and supplies the process and window
identity only. No GUI input is sent. The script adds `taskGrant` to the request
itself; the daemon does not send it yet.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    .claude/skills/verify/desktop-task-grant.ts
```

The host lists `taskGrant`. A click on the listed origin is sent. A click on
another origin, a click in the payment frame and text typed into its focused
field are refused as `site_not_approved`. A focus on that field, which sends no
click, is sent because the page itself is listed. Without `taskGrant` the click
on another origin is sent, as step by step. An approved payment card adds only
the origin of the page it was approved on: its press there is sent, and a press
on a third origin is refused.

Expect exit zero, `sent=4 refused=4` and `driver_clicks=4`.

Run the same proof on `dev` from before this change: the host lists no
`taskGrant` feature, so the script stops before the first input.
