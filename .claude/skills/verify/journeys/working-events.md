# Check working-session events

Use a fresh evidence directory on an isolated host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/snapshot-working.ts
```

With 20,000 synthetic workers, publish two processing updates, a queued
update and a deletion. The WebSocket client must receive processing once,
then queued, then an empty list. Record elapsed time through the following
health response and require zero direct working-list queries.
