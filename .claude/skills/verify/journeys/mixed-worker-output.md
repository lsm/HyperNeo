# Reclaim compiler output beside retained worker files

Use the metadata-only isolated daemon setup. Put pinned Bun and system
utilities on PATH without external agent executables. The helper creates a
synthetic Desktop session database and generates real Bun bytecode.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/worker-output-ownership.ts
```

Read `mixed` in `worker-output-ownership.json` and check the wrapper exit code.
The owner RPC sweep keeps the compile job while the Desktop peer is open
inside it, then while a file descriptor remains open. Once both close the
next sweep removes the job, the scratch cache and the cache beside a report.
The mixed root keeps its receipt. The report, a lookalike cache entry, a Git
checkout, evidence, fixtures, rollback files and models retain their contents.
Before the fix all three removal flags are false.

Check `reopening` for both `scratchRestored` and `jobRestored`. The helper
opens a Desktop session at the original path during the final ownership
read after isolation. Both paths must return intact before the next idle
sweep. Without the final driver check both flags are false.
