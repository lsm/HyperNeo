# Write beside a password field

`set_value` must fill an ordinary field and refuse a password field with
`secure_field` before anything reaches the driver. A token that a whole read misses
is the driver's to find or refuse; one that a cut read misses gets
`target_read_incomplete`.

`type_text` follows the same rule, for a named field and for the focused one. When
a cut read does not show the focused control, macOS is asked for it, and text with no
token is refused only when macOS cannot tell either.

`press_key` follows it too, for every key: Return and Tab on a password field are
refused as well, so a form is submitted with its button.

Use an unlocked Mac with Firefox, where the terminal has Accessibility access. The
script opens a local form in its own Firefox with a temporary profile, writes a
synthetic value to both fields with `set_value`, `type_text` and `press_key`, and
quits it. That Firefox comes to the front for a few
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

Expect exit zero. `set_value` ends at `page: name=9 password=0`; before its fix it
ended at `name=9 password=9`. `type_text` starts with the password field focused and
ends at `page: name=27 password=0`; before its fix the password field was written.
Each `type_text` carries `ui_tree_revision`, so the last one also shows that the
secure field read does not leave that revision stale. `press_key` also starts in
the password field and ends at `page: name=2 password=0`; before its fix each key
was written there.

CI runs the same refusal with a fake driver, including an approved card and a
missing field, in `packages/desktop/tests/worker-drivers.py`.

Not covered: Safari and Chrome pages, and native apps.
