# Check active sessions in the Neo snapshot

Use a fresh evidence directory on an isolated host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/snapshot-working.ts
```

With 20,000 synthetic workers processing, the first WebSocket snapshot must
show only the active Neo session. Once that session becomes idle the list must
be empty. Record both timings and require zero direct working-list queries
on the main connection.
