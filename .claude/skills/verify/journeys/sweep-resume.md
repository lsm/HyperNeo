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

With a fresh evidence directory, verify interruption at the release boundary.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/sweep-release-checkpoint.ts
```

The first daemon stops after recording the release intent and before removing
the directory. The resumed sweep keeps it and removes a sibling. A full disk
keeps the interrupted directory again. After writes recover, the next sweep
removes it. Check the three counts in `proof.log` and require exit code zero.

Both proofs control when cleanup starts so host disk pressure cannot consume the
saved checkpoint before the tested sweep.

In a fresh evidence directory, exercise recovery from an invalid checkpoint.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/sweep-invalid-checkpoint.ts
```

One sweep starts from truncated JSON and another from a checkpoint with an
invalid shape. Check that both original files were retained byte for byte and
that both directories were reclaimed. Require exit code zero.

Run `busy-output-cleanup-retry.ts` on a fresh isolated daemon. Its first sweep
encounters a busy output removal lease. After restart, require the sweep to
reclaim the two busy outputs and retain the interrupted sibling until another
sweep. Verify that all three evidence files remain.
