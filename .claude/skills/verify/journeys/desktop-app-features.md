# Desktop app feature list

The Desktop host's build reply lists the features it supports, and the daemon's
`readDesktopAppBuild` reads them. A host that lists none, because it predates the
list, reads as an empty list, so the daemon relies on no new check there.

Build two hosts from the real control-socket code (a build host fits; set
`CARGO_TARGET_DIR` so the copies come from a known place):

```bash
M=packages/desktop/tests/driver-host/Cargo.toml
B=$CARGO_TARGET_DIR/debug/desktop-driver-fixture
cargo build --locked --manifest-path $M && cp $B "$HOSTS/current"
git checkout <a commit before the feature list> && cargo build --locked --manifest-path $M && cp $B "$HOSTS/old"
git checkout -   # back to the checkout under test
bash .claude/skills/verify/desktop-app-features.sh /absolute/evidence/dir "$HOSTS/current" "$HOSTS/old"
```

The helper starts each host on its own data directory, advertises itself as the
daemon the host answers, and asks for the build through `readDesktopAppBuild`.

Pass means the script prints `desktop app features journey: PASS`:

- `current.json` has `features: ["targetVisible"]`;
- `old.json` has a commit and `features: []`.

Not covered: the signed release app.
