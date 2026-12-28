# Publish and read handoffs on slow storage

Use pinned Bun 1.5.0 and fresh absolute evidence directories.

```bash
proof=.claude/skills/verify
bash "$proof/proof-run.sh" "$EVIDENCE/publish" "$proof/handoff-slow-storage.ts" 9387 publish
bash "$proof/proof-run.sh" "$EVIDENCE/read" "$proof/handoff-slow-storage.ts" 9387 read
```

The worker publishes a synthetic draft through its MCP operation handler.
The human reads the published file through an isolated daemon WebSocket.
The proof checks exact bytes, read-only mode, one link and an identical retry.
Slow metadata access adds 1.2 seconds per lookup of the draft directory or
published file. Require exit code 0, zero sync calls, at least one async call
and a peak event-loop gap under 500 ms.
