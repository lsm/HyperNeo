# Release finished work on slow storage

Use pinned Bun and a fresh absolute evidence directory for each mode.

```sh
proof=.claude/skills/verify
for mode in present missing; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$mode" \
    "$proof/todo-release-folder-lag.ts" "$mode" || exit
done
```

The daemon releases a finished synthetic worker while its folder check takes
1.2 seconds. In `outcome.json`, the worker must be archived in both runs.
The session in the worker's scratch area must be archived only when the worker
folder exists.

Require exit code zero in `run-status.json`. Each `slow-file.jsonl` must show
one asynchronous check, zero synchronous checks and a longest heartbeat gap
below 500 ms.
