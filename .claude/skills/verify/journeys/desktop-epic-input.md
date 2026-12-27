# Epic Games Launcher input on macOS

Run these checks from the repository root. Both commands must exit zero.
Compare the revisions printed for `cua-driver-sdk` and `platform-macos` with
the commit pointed to by the published driver tag.

```sh
cargo tree --locked --depth 1 --manifest-path packages/desktop/src-tauri/Cargo.toml
cargo tree --locked --depth 1 --manifest-path packages/desktop/tests/driver-host/Cargo.toml
```

Verify the archive and executable digests against the release before signing.
After deployment, read `system.health` and confirm the daemon and running
`desktopApp` both report builds containing the pin.

Use an authorized HyperNeo desktop worker on an idle Mac with the launcher
already open. Keep another app in front. Capture the launcher window and use
its current revision for a pixel click in the empty email field. Require a
visible caret. Read again before each action. Type the harmless sample
`Test+é` and check the exact text appears once. Press Tab and check that
focus moves. Never submit the form or enter credentials.

Check that each foreground retry follows an explicit refusal before dispatch,
targets the same window and restores the original frontmost app. Record the
builds and observed changes. A successful tool reply alone cannot prove input
landed. Stop if the target changes or the user resumes input.
