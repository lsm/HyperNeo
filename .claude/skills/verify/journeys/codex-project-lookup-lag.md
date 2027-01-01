# Start work after a slow Codex Desktop project lookup

Run both scenarios with pinned Bun and a fresh evidence directory for each.

```sh
proof=.claude/skills/verify
for scenario in reuse create; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$scenario" \
    "$proof/codex-session-name-responsiveness.ts" "$scenario" || exit
done
```

Start a Codex Desktop worker through the daemon WebSocket RPC with a synthetic
app-server and a symlinked folder. In `reuse`, find the matching project on the
second page using the requested path. In `create`, send the canonical path and
its idempotency key. Confirm that the new thread receives the correct project ID
and the session title is recorded while holding the naming lock.

For the injected 1,600 ms path lookup, require a successful health reply before
the lookup ends, zero synchronous resolutions and a heartbeat gap below 500 ms.
Check the timing JSON and wrapper exit status for both runs.
