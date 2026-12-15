# Open a snapshot through an old project link

Use a fresh evidence directory on an isolated host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/snapshot-project-reads.ts
```

The WebSocket snapshot lists 1,000 active projects. Opening the merged project
must show only the target project, with the same repository, folder and redirect.
Compare the two timings separately. Require zero project queries on the main connection.
