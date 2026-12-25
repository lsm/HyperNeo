# Press with the revision of the last read

Use an idle Mac with Swift and a Developer ID Application identity. The embedded
Desktop host and the pinned driver press three buttons in a small web window the
script builds, signs and closes. No other app is touched.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test
APPLE_SIGNING_IDENTITY=<sha-1> python3 .claude/skills/verify/desktop-fresh-revision.py \
    packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
    <pinned-driver-archive.tar.gz> "$EVIDENCE"
```

Each press changes the page. The window is read after it, and the next press
carries that read's `ui_tree_revision`. Repeating a press after its page changed
must return `stale_revision`.

Expect exit zero and `sent on the first try, refused after the page changed` for
all three buttons. On `dev` from before this change the second button is refused
with `stale_revision`, although the window was read right before it.
