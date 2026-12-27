# Reclaim checkouts after a todo moves workers

Use the metadata-only setup in [SKILL.md](../SKILL.md) with pinned Bun.

```bash
bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/moved-worker-cleanup.ts
```

The helper creates a synthetic source repo and a local bare origin. It creates
and archives workers through the daemon, then records their todos moving to
replacement workers whose checkouts were already removed. One todo moves back
to its original worker while the replacement's removal receipt is still on file.
Another moves from HyperNeo to an archived Codex worker while the original
checkout's removal receipt is still on file. The Codex thread is seeded in the
disposable native state database.

Run the real owner RPC for `work.cleanup.sweep`. The clean exclusive checkout
and both checkouts with mismatched receipts are reclaimed. Legacy checkouts
without an exclusive claim are identified and kept, including one with only
an archived-worktree record. A dirty checkout and one occupied by a process are kept
with their specific reasons. Check the filesystem and require exit code zero.

`observed.json` records the sweep reply and which checkouts remain.
