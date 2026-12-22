# Windows and Linux desktop control

On each native runner with Bun 1.5.0, the desktop Rust dependencies and the
workspace dependencies installed, run `bash packages/desktop/tests/portable-control.sh`.
The portable driver workflow runs this after staging the worker.

The fixture starts the same Control listener as the desktop app in a fresh data
directory. A second listener must fail. The daemon connector must receive
`not_daemon` for a stale process start, then report the current commit through
the app health read with a valid runtime record. Aborting an open connection must destroy it within one second. A click must return
`guards_unavailable` with no dispatch. Expect `stale=refused build=matched aborted=true clicks=0`
and exit zero. This does not exercise native app identity or grant adapters.
