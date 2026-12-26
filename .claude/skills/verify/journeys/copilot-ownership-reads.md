# Copilot discovery on slow storage

Run the isolated daemon with a free loopback port and a fresh evidence destination.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/copilot-history-find.ts 9386 slow-ownership
```

The synthetic SDK lists 100 sessions with no worker directory. The fixture adds
12 ms per worker file probe or directory listing. Compare the longest timer gap
in milliseconds in observed.json before and after the change. Expect one async
listing and zero synchronous probes. The first 20 results remain visible in
`work.find`. Run the owned history journey too to check duplicate suppression.
