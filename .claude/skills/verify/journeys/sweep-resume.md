# Resume interrupted work cleanup

Run the metadata-only proof with pinned Bun and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/sweep-resume.ts
```

The first daemon stops after committing four of 33 synthetic evidence folders.
The second opens the same database and receives scheduled, disk and manual
requests together. Check that both queue rows complete, the manual digest
contains all 33 folders, and the checkpoint disappears. In `counts.json`,
expect 29 folder reads and zero repeated output inventories on restart.

Run the output sweep receipt and retained checkout owner journeys with a PATH
limited to pinned Bun and system tools so installed provider CLIs cannot affect
synthetic ownership checks.
