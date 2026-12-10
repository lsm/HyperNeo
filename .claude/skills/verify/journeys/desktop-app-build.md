# Desktop app build in health

`system.health` reports the build of the HyperNeo desktop app serving the
daemon's Desktop control socket, and whether it matches the daemon's commit.
A deploy smoke is refused (`desktop_app_must_contain_merge`) while that app
lacks the merge.

Build three hosts from the real control-socket code (a build host fits; set
`CARGO_TARGET_DIR` so the copies come from a known place):

```bash
M=packages/desktop/tests/driver-host/Cargo.toml
B=$CARGO_TARGET_DIR/debug/desktop-driver-fixture
cargo build --locked --manifest-path $M && cp $B "$HOSTS/current"
HYPERNEO_BUILD_COMMIT=<another 40-char commit> cargo build --locked --manifest-path $M && cp $B "$HOSTS/stale"
git checkout <a commit before the build request> && cargo build --locked --manifest-path $M && cp $B "$HOSTS/old"
git checkout -   # back to the checkout under test
cd packages/web && bun run build && cd ../..
TMPDIR=/private/tmp bash .claude/skills/verify/desktop-app-build.sh /absolute/evidence/dir \
  "$HOSTS/current" "$HOSTS/stale" "$HOSTS/old"
```

The helper launches an isolated daemon, writes the runtime advert a non-test
daemon writes (test daemons skip it, and Desktop only answers its advertised
daemon), then starts each host in turn and reads `system.health` over RPC.

Pass means the script prints `desktop app build journey: PASS`:

- `no-app.json` has `desktopApp: null`;
- `current.json` has the daemon's commit and `matchesDaemon: true`;
- `stale.json` has the other commit and `matchesDaemon: false`;
- `old.json` has `commit: null` and `matchesDaemon: false`.

Not covered: the signed release app, and the deploy smoke refusal, which unit
tests cover in `neo-coding-delivery.test.ts`.
