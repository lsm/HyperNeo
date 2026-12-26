# Pull request ownership with long messages

Run against a fresh isolated daemon with room for 8,000 synthetic deliveries
(about 504 MiB of message text plus database and journal space).

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/turn-delivery-cost.ts verify
```

Set EVIDENCE to a new absolute directory. Check turn-delivery-cost.json for
the owned turn and mention lookup durations, a concurrent WebSocket snapshot
and the maximum interval between timer ticks. Both lookups must return the
seeded attribution in under 250 ms each, with no timer gap of one second.
