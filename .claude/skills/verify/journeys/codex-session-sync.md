# Sync a large Codex session list

Run on an isolated test host with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/codex-session-sync.ts
```

Compare the three worker read and end-to-end sync times on 350,000 synthetic threads.
The full snapshot must retain 500 folders and one project root. Sync must return
8,279 sessions in newest-first order with their displayed titles, including 500
recent archives and one older closure. It must return no folder or root rows.
Each worker read must take under 250 ms. Expect 8,279 writes followed by two corrections on each replay and exit code 0.
