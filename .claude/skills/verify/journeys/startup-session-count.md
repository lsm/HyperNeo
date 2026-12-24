# Starting the daemon counts its sessions without reading every session

Every start recounts the sessions shown in the sidebar totals, in case the stored
totals are wrong.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/startup-session-count.ts
```

The helper boots an isolated test daemon, adds 8,000 synthetic sessions with 40 KB
of settings each, stores wrong totals and boots again. End state: the totals are
right again, including for sessions with broken or empty context, and the recount
takes under 25 ms of the start. Exit status is non-zero on any miss.
