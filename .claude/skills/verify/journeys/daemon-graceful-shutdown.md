# Daemon shutdown finishes cleanly

After changing the daemon's shutdown code, launch an isolated daemon, then send
`SIGTERM` to the process in `$RUN/daemon.pid` and wait for it to exit.

`$RUN/daemon.log` must show `[Daemon] Graceful shutdown complete` and no
`Error during cleanup:`. The error path is covered by the `error: true` case of
"retains pending slow SQL" in
`packages/daemon/tests/unit/1-core/core/daemon-app-cleanup.test.ts`.
