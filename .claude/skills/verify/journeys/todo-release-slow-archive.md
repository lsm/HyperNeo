# A slow worker archive does not hold up the todo refresh

Archiving a finished worker can take a minute. The refresh settles todos and
ends without waiting for it, and the next refresh does not archive it twice.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/todo-release-slow-archive.ts
```

Pass: two refreshes finish while the only finished worker's archive is held,
with one archive call, the session still active and no release recorded. Once
the archive is let go the session is archived and the release is recorded.
`run-status.json` has exit code 0.
