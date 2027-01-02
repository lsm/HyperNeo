# Archive a released Claude Code background transcript

Run with pinned Bun and a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/claude-background-archive.ts
```

The isolated daemon receives `neo.session.archive` through its local WebSocket.
A CLI fixture removes the background job record. The installed Agent SDK
archives the saved transcript in the disposable home.

Require exit code zero and two successful archives in `archive.json`. A
failed marker write preserves a user-started job so it can retry. After the
workspace is removed, that job and a daemon-started worker whose job record
is gone can both archive. Both have the marker Claude Desktop uses for sidebar
discovery. An interactive resume and an unrelated transcript refuse archive.
All three transcript files remain byte-for-byte intact.
