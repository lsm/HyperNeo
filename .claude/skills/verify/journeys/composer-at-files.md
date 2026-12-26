# No file list on `@` in the composer

Typing `@` in the composer does not list workspace files, and the daemon has no
`reference.search`. A saved `@ref{file:…}` token still renders as a chip.

Build the web UI, then run with a fresh absolute evidence directory:

```bash
bash .claude/skills/verify/with-run.sh \
  .claude/skills/verify/composer-at-files.sh <evidence-dir> 9327
```

Require `PASS`, zero listed file entries, and the two `after-*.png` screenshots.
Set `VERIFY_PHASE=before` to run the same journey against a build that still has
the file list.
