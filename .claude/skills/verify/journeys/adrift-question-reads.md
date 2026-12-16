# Check pull request reminder cards during sweeps

Use a fresh evidence directory on an isolated host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-pr-adrift-card.ts
```

With 20,000 retired questions, record eight sweep durations and require zero
direct question lookups by ID during sweeps. Check the WebSocket snapshot
for one card per pull request after three reminders. Leaving one alone must
silence that head. Closing the other must retire its card. A new head must
start a new reminder sequence.
