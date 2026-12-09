# Desktop first-run setup

On macOS, build the web bundle and Desktop sidecar, then build a debug Desktop
with an isolated app identifier. Use an unlocked desktop or Locked Use.

```bash
bun run --cwd packages/desktop build:sidecar --dev
cargo tauri build --debug --bundles app --config \
  '{"identifier":"io.hyperneo.verify.first-run","productName":"HyperNeo First Run Verify"}'
bash .claude/skills/verify/desktop-first-run.sh "$DESKTOP_EXECUTABLE"
```

Run the build from `packages/desktop` and the helper from the repository root.
Set `DESKTOP_EXECUTABLE` to the absolute path to the debug app's executable in
`Contents/MacOS`. The helper builds the web assets at the daemon's exact commit
and uses a free loopback port and a credential-free test environment
with a disposable home, data directory and database. It writes the runtime
advertisement that test daemons skip, then launches Desktop against that daemon.
It pauses with the Desktop window open at each checkpoint and closes both
processes on exit. The final line confirms the daemon port is free.

The first Desktop window shows **Set up HyperNeo** and **Name this device**
without typing a code. The helper reports one human owner and that the setup
link is no longer available. Reopening the window shows Neo signed in with
the original owner device. Use the helper's PID to select each window and enter `pass` only after
observing the expected screen.

To reproduce a returning device authentication failure without screenshots, run
the same helper with `--headless`. It launches the native app twice and checks
that the first launch creates one human owner and the second authenticates as
that device, including opening a WebSocket from the webview. The headless run
leaves the two visual checkpoints for a separate run.

This journey covers a debug build attaching to an isolated daemon on macOS.
