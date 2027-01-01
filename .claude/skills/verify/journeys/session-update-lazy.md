# Save drafts without opening idle sessions

Use the isolated daemon setup in [SKILL.md](../SKILL.md). Run the proof on
the same source tree as the change.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/session-update-lazy.ts
```

The proof saves drafts in 60 persisted sessions through WebSocket RPC. All 60
drafts must persist without opening their session runtimes or submitting an
extra write. One session has a truncated command list. Its draft must save
without changing the stored command list. Open one session and check that it
shows the saved draft and accepts a new one.
Join a second session's channel and check that its next
update arrives on the WebSocket. A local observer must also receive an update
while the request and reply lag diagnostics are running.

Require exit 0 and check `cold-metadata-write.json`.
