# Check daemon health during a coding sweep

Run on an isolated host with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/sweep-repos.ts
```

The isolated daemon has 400,000 synthetic project aliases for one repository.
An empty watch preference must avoid that repository. With the preference absent,
the real sweep must reach the synthetic GitHub stub for the project repository.
Check that no project list scan ran on the main connection and that a concurrent
WebSocket health request took under 250 ms. The stub deliberately fails external
reads and records their arguments without contacting GitHub.
