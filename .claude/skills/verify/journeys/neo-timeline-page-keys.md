# Neo timeline page keys

Run from the worktree with Bun 1.4.4 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-timeline-page-keys.ts
```

The helper starts an isolated daemon, seeds 100,000 synthetic rows per kind and
calls the registered database worker through the daemon's gateway. It checks
initial, older and forward pages across ties and compares the newest 30 eligible
answers with the existing snapshot reader after skipping newer foreign answers.
The evidence captures each query plan and the returned keys. Pass requires exit
0, one statement per page and the chronology and partial answer indexes in all
three plans.

The timeline RPC and Web reader activate in later slices. Run the full reader
and its 20 ms RPC gate when those entry points are wired.
