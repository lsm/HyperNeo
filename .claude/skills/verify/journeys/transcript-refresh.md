# Transcript search and usage refresh together

Run the isolated daemon with fresh Claude and Codex transcripts. The helper
seeds an upgrade with a pending, processing and completed job in each old queue.
It also leaves a recent in-flight refresh to simulate an interrupted daemon.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/transcript-refresh.ts
```

The daemon retires the interrupted claim and the startup pass exposes one turn and one usage call per client through
`work.find` and `usage.query`. The helper appends another turn and call to each
transcript and waits for the regular minute pass. Both operations then see two
per client. Check that the one pending successor remains and completed legacy
jobs are preserved when migration removes old active jobs.
