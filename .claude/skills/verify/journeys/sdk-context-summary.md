# Refresh chat context while token counting is slow

From the repository root with Bun 1.5.0, run the proof with a fresh absolute evidence directory.

```sh
proof=.claude/skills/verify
bash "$proof/proof-run.sh" "$EVIDENCE/context" "$proof/sdk-context-summary.ts"
```

The isolated daemon sends a chat turn through the bundled Claude Agent SDK to a
loopback model. The model replies normally and the token-counting endpoint waits
three seconds. A paired WebSocket client subscribes to the same context event the
chat uses. Before the fix, token-count requests arrive, the context request times
out, and the client receives no snapshot from the turn. After the fix, expect exit
0, zero token-count requests and zero timeouts. The client receives the latest
model usage, context capacity, category breakdown and SDK compaction threshold.
Read the counts and received snapshot in `sdk-context-summary.json`.
