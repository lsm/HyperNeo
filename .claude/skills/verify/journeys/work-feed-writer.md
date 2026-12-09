# Work-feed indexing on the DB gateway

Run on the pinned Bun using the shared proof wrapper. It starts an isolated
daemon with synthetic Claude and Codex transcripts and 12,000 unrelated
checkpoints. It runs the real registered feed jobs and brackets them with
authenticated health RPCs. It needs no model or native app.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/work-feed-writer.ts
```

Both transcripts become searchable with complete checkpoints. An unchanged
Claude file is skipped. A forced checkpoint failure during its next write must
leave both the checkpoint and search index unchanged. The retry indexes the
append once. Switching scope to own removes the foreign Codex feed. Switching
back restores it, and removing the Codex file prunes its checkpoint and all 65
search rows again. Removing a Claude transcript makes the feed re-index the
shared turn from its surviving sibling. The evidence records these outcomes from a separate SQLite connection
and counts targeted feed statements on the daemon's main connection. This
count must be zero. The baseline fails that assertion.
