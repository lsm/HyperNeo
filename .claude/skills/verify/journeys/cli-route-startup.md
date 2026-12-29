# CLI route startup

Launch `bun packages/cli/main.ts --port <free-port> --workspace <fresh-directory>`
with a clean environment, an isolated home, data directory and database,
`NODE_ENV=test` and `HYPERNEO_SPACE=on`. Capture stdout from launch.

To expose the race in a disposable build, insert `await Bun.sleep(1200);` just
before `daemonContext.server.stop();` in `packages/cli/src/prod-server.ts`.
A HEAD request to `/setup` can succeed during that pause. The old route fixture
then starts its checks against the temporary daemon listener.

Wait for `Production server running!` before sending the route requests.
POST empty JSON to `/relay/enroll` and expect 403 with a JSON error. POST
`{"code":"unknown-invitation"}` to `/neo-peer/pair` and expect 401 with
`invalid_invite`. Send SIGINT, wait for exit 0 and remove the isolated data.
Repeat on the unmodified build.
