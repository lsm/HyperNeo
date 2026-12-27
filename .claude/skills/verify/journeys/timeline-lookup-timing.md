# Slow timeline reads

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/timeline-linked-sessions.ts --timings
```

Read the same page twice over WebSocket. Delay one of nine Claude Desktop status
calls on the second read. Only that read should emit a warning, with the count
and maximum duration for the adapter and operation. Check that the pages match
and the warning omits session IDs, titles and paths.
