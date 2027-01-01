# SDK transcript lookup on slow storage

Run each scenario with pinned Bun and a fresh evidence directory.

```sh
proof=.claude/skills/verify
for action in switch delete; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$action" "$proof/sdk-transcript-path-lag.ts" "$action" || exit
done
```

The isolated daemon receives `session.model.switch` or `session.delete` for a
synthetic session with a symlinked workspace. The first scenario verifies that
the provider switch cleans the original transcript. The second verifies that
the session and its transcript are removed. Both check that a sibling
transcript in the same project stays byte-identical.

Inject 1.2 seconds into canonical path resolution. Each run must observe at
least one asynchronous resolution, zero synchronous resolutions and a
daemon heartbeat gap below 500 ms.
