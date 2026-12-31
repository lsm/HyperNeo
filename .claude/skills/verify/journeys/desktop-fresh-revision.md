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
carries that read's `ui_tree_revision`. A press that carries the revision from
before its page changed must be sent too: only an approved input is held to the
page its card showed.

Expect exit zero and `sent on the first try and after the page changed` for
all three buttons. Without this change the press after a page change is refused with
`stale_revision`.
