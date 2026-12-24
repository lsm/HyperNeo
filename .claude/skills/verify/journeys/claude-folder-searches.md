# Many folder searches at once stay cheap

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/claude-folder-searches.ts
```

The sidebar checks every project for running work when a page loads, one `work.find` per folder. The
helper gives an isolated daemon 19,200 synthetic Claude Code transcripts in 2,400 folders and 1,900
Claude Desktop records, then sends 20 searches for different folders at once, five times. Each folder
must come back once, with its own Desktop session. The median burst must use under 100 ms of the
daemon's main thread.
