# Usage ingest counts each call once across a restart

Use SKILL.md's metadata-only wrapper and a fresh evidence directory:

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/usage-ingest.ts
```

Test daemons skip ingest unless `HYPERNEO_TEST_USAGE_INGEST=1`; the helper sets
it. No model, credentials or real stores are used. The helper writes a synthetic
Claude transcript under the fresh HOME's `.claude/projects` (one call stored on
two lines) and a Codex rollout under `.codex/sessions` that ends mid-line,
before a compaction and a checkpoint reset. It starts a real daemon, waits for
the startup `work.transcripts.refresh` job to complete, stops it, moves the rollout to
`.codex/archived_sessions` as Codex does when it archives a thread, appends the
rest there, and starts the daemon twice more on the same database. A pending pass
keeps its 60-second slot, so each restart waits up to 90 seconds.

Pass: before the restart, 4 calls and one pending next pass; after it, the
ledger's call keys equal one full read of both files computed by the pure
parsers (6 calls, Codex keys after the reset carry `resets` 1, no duplicates,
1 compaction); the third start leaves the rows unchanged. Each pass's rows,
compactions, cursors (with the saved Codex parse state) and pending job are in
`1-before-restart.json`, `2-after-restart.json` and `3-rerun.json`.
