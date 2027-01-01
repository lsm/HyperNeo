# SDK transcript edit order

Start with pinned Bun and a fresh evidence directory.

```sh
proof=.claude/skills/verify
bash "$proof/proof-run.sh" "$EVIDENCE/switch-delete" "$proof/sdk-transcript-path-lag.ts" switch-delete
```

Switch a synthetic session's provider over WebSocket. Once the first canonical
workspace lookup starts, send `session.delete` for the same session. Only the
first lookup is delayed. Both requests must succeed. Confirm that the rewrite
made its backup before deletion removed the transcript and that the sibling
transcript stays byte-identical.
