# List and open Copilot work on slow storage

Run the proof on an isolated daemon with a free loopback port and a fresh absolute evidence path.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/copilot-history-find.ts 9386 slow-worker-record
```

The fixture delays reads and ownership checks for one synthetic Copilot worker record by 1.2 seconds per call. `work.find` must show the owned work once and `work.status` must return the saved reply. Both must exercise the delayed file calls and keep the longest event-loop gap below 500 ms. Check `observed.json` for the gap and the counts of synchronous and asynchronous calls. The wrapper exits nonzero if any condition fails.
