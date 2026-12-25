# Set a value beside a password field

`set_value` must fill an ordinary field and refuse a password field with
`secure_field` before anything reaches the driver. A token that is not in the
window is refused with `target_unverified`.

Use an unlocked Mac with Firefox, where the terminal has Accessibility access. The
script opens a local form in its own Firefox with a temporary profile, sets both
fields to a synthetic value and quits it. That Firefox comes to the front for a few
seconds, because the driver writes a web field only when it takes keyboard focus. The
page puts the length of each field in
its title, so the result comes from the page and not from the driver's reply.

The driver is a development build of the version pinned in
`packages/desktop/build-cua-driver.sh`: run `cargo build --locked -p cua-driver` in
that source without `CUA_DRIVER_EMBEDDED_PARENT_REQUIREMENT`. The packaged driver
accepts only the signed app as its parent.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-password-value.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
    <path to the development cua-driver>
```

Expect exit zero and `page: name=9 password=0`. Before the fix the page ends at
`name=9 password=9`.

CI runs the same refusal with a fake driver, including an approved card and a
missing field, in `packages/desktop/tests/worker-drivers.py`.

Not covered: Safari and Chrome pages, and native apps.
