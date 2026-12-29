# Resume interrupted work cleanup

Run the metadata-only proof with pinned Bun and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/sweep-resume.ts
```

The first daemon fails during reporting after saving four synthetic folders.
Check that the disk job joining this manual sweep returns to pending with one
retry. Add 29 folders before the next sweep.
The second opens the same database and receives scheduled, disk and manual
requests together. Check that both queue rows complete, the manual digest
contains all 33 folders, and the checkpoint disappears. In `counts.json`,
expect 29 folder reads and zero repeated output inventories on restart.
The final manual request injects ENOSPC on every checkpoint write. Check that
the log records failed writes and the digest still covers all 33 folders.

Run the output sweep receipt and retained checkout owner journeys with a PATH
limited to pinned Bun and system tools so installed provider CLIs cannot affect
synthetic ownership checks.
