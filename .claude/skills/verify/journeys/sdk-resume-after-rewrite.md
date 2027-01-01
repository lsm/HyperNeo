# SDK resume after a provider switch

Run with pinned Bun and a fresh evidence directory.

```sh
proof=.claude/skills/verify
bash "$proof/proof-run.sh" "$EVIDENCE/switch-resume" "$proof/sdk-transcript-path-lag.ts" switch-resume
```

Switch a synthetic session's provider over WebSocket. After the switch enters
the delayed workspace lookup, choose to resume as-is via `session.sdkResumeChoice`.
At the SDK launch boundary, read the transcript the resumed query would replay.
It must contain the visible response with the old provider's thinking removed.
Both RPCs must succeed and the sibling transcript must stay byte-identical.
