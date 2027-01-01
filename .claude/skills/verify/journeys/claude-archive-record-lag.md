# Archive Claude Desktop sessions on slow storage

Use pinned Bun and a fresh absolute evidence directory for each mode.

```sh
proof=.claude/skills/verify
for mode in open archived; do
  bash "$proof/proof-run.sh" "$EVIDENCE/$mode" \
    "$proof/claude-archive-record-lag.ts" "$mode" || exit
done
```

The daemon reads a synthetic Claude Desktop record over a path with an injected
1.2-second read delay. In `archive.json`, an open session must become archived
after one call to the fixture Desktop helper. An already archived session must
return `archived: false` without calling the helper.

Require exit code zero in `run-status.json`. Each `slow-file.jsonl` must record
the initial read and fresh reread as asynchronous calls, zero synchronous
calls and a longest heartbeat gap below 500 ms.
