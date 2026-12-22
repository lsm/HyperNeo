# Relay enrollment through the CLI server

The daemon app's own server and the CLI server entry points keep separate route
tables. Prove `/relay/enroll` through the CLI, as a phone meets it. Use a fresh
scratch directory, `NODE_ENV=test`, no provider keys, and a free port.

```sh
env -i PATH="$PATH" HOME="$S/home" TMPDIR="$S" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$S/data" DB_PATH="$S/data/daemon.db" \
  bun run packages/cli/main.ts --port "$PORT" --workspace "$S/ws" &
curl -s -w ' status=%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{}' "http://127.0.0.1:$PORT/relay/enroll"
```

A request without a device credential must answer `403` with
`https_device_required`. A `404` means the CLI server lost the route. Stop the
server by its process ID and delete the scratch directory.

`packages/cli/tests/relay-enroll-route.test.ts` runs the same request.
