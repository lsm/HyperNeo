# Check model hold refreshes

Run the isolated daemon with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/model-hold-notices.ts
```

With 20,000 synthetic workers, check eight driver refreshes through WebSocket
snapshots and notice events. Expect one login alert and one long-limit alert,
no duplicates during retry, no alert for a short limit, and no notice after
recovery. Require zero working-list reads on the main connection. Elapsed
times include the wait for the driver refresh processor to claim each job.
