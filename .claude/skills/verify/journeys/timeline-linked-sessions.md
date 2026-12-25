# A timeline page with linked sessions loads quickly

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/timeline-linked-sessions.ts
```

A timeline page shows an Open link for every message that names a session. The helper gives an
isolated daemon 1,900 synthetic Claude Desktop sessions, 5,400 Codex threads and a conversation with
nine linked sessions, then reads the page from three clients at once, five times. Every page must
carry all nine links. The median round must use under 40 ms of the daemon's main thread and finish in
under 60 ms, which fails when a linked session's status scans every Desktop record.
