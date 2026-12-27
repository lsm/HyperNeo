# Skip directories in new worker checkouts

In the source repository, set `git config --local hyperneo.workerExclude assets/large/,fixtures/generated/`.
Use comma-separated literal directories relative to the repository root, each ending in a slash.
Git enables worktree configuration in the repository. The sparse patterns apply only to
new worker worktrees and [eligible idle workers](idle-worker-exclusions.md). Use the worker brief to restore a
directory. Unset the key to resume full checkouts for future workers.

Run the lightweight Git journey with a fresh isolated home and data directory,
using the metadata helper environment from [Verify](../SKILL.md).

```sh
VERIFY_PROOF_RUNTIME=node bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/worker-sparse.ts
```

Require exit zero and two removal receipts. A smudge filter must run only on
explicit expansion. The helper uses real Git and the production archive lock
and cleanup functions with synthetic ownership and archive confirmation.
Changed patterns, an extra admin file, an index flag and an edited file must
each prevent removal. The source file must survive both archives.
