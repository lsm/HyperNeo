# Transcript search and usage refresh together

Run the isolated daemon with fresh Claude and Codex transcripts under its test
home. The helper uses the daemon's ordinary job processor and authenticated RPC.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/transcript-refresh.ts
```

The startup pass makes one turn and one usage call from each client visible in
message search and usage reporting. Append another turn and call to each source.
The next minute's pass exposes two hits and two calls per source. Confirm that
one successor remains scheduled and the legacy queues have no pending jobs.
