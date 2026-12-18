# Approve a click when every read advances the revision

Use macOS with Finder running and Bun 1.5.0. The helper passes the worker's
approval read and click through the embedded Desktop host to a fake driver.
Finder supplies the process and window identity only. No GUI input is sent.

```sh
bash .claude/skills/verify/resource-check.sh &&
  cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-approved-click.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture"
```

Expect exit zero, `approved=2 refused=4` and `driver_clicks=2`. The token
and point clicks each reach the driver once with the checked revision.
A changed button or changed page text on the guard read prevents both.

For live confirmation on an unlocked Mac, serve a loopback page with a
counting button. Approve one click by token and one by point. Check the
count after each. Change the button label before approving a third click.
The card must report refusal and the count must stay at two. Close the test
tab and stop the server. Record live evidence separately.
