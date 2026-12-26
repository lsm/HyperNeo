# Move a signed step after a restart

Run with a fresh evidence directory and the pinned Bun.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/retarget-restart.ts
```

The isolated daemon handles a Neo MCP move and reopens a pending move on a second boot.
Only the Codex worker is synthetic. The proof uses the normal start operation with a
recording adapter and local delivery storage. No model runs.

Expect one new start per step, even after a repeated request or recovery. The signed
revision must still match. Check the requested model in both saved todo reads.
The old worker must report stopped, with its held delivery and recovery note gone
and the unrelated queued delivery intact. An incompatible provider or a recovery
still in progress must leave the old worker queued.
