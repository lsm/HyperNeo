# Worker runtime folders live under ~/HyperNeo/Workers

`workerRoot()` in `packages/daemon/src/lib/data-dir.ts` (overridable with
`HYPERNEO_WORKER_ROOT`) names `~/HyperNeo/Workers`. Everything a worker writes
that a human may want to open — the shared `worktrees/` tree, per-repo
`projects/`, `work/builds/<key>`, `work/scratch/<key>`, Claude Desktop
`claude-worktrees/`, Copilot `copilot-worktrees/`, the exclusive workspace and
handoff drafts — now roots there. `work/gh-config/<key>` and
`work/evidence/` stay under the daemon data root because only the daemon reads
them.

Run the worker sandbox proof exactly as `worker-sandbox.md` describes:

```bash
bash .claude/skills/verify/proof-run.sh <absolute-evidence-dir> \
  .claude/skills/verify/worker-sandbox.ts
```

The proof asserts the worker-root layout end to end:

- `evidence/work-locations.json` records every route (Claude policy env, Codex
  `shell_environment_policy.set`, SDK settings env); each `HYPERNEO_WORKTREES`,
  `HYPERNEO_BUILDS` and `TMPDIR` must sit under the run's
  `$HOME/HyperNeo/Workers` and exist on disk.
- The SDK Bash turn writes its report into `HYPERNEO_HANDOFF_DIR`, which now
  resolves to `<worker root>/handoffs/<session>/drafts`, and
  `handoff-published.json` proves the daemon reader publishes it from there.
- `evidence/runtime-cleanup.json` and the archive-retry evidence show a
  finished sandbox releasing its scratch folder (empty runtime removed,
  nonempty or locked runtimes preserved for the sweep).

Preview the proof's worker folders directly: after a run, list
`$HOME/HyperNeo/Workers` (in a proof run, `<run>/home/HyperNeo/Workers`) and
open `work-locations.json` next to the worker folders it names, so the paths a
worker is told about and the folders on disk are seen together. The release
sweep (`work-cleanup/runtime.ts`) and the archive and sandbox release paths
only watch the worker root; folders left under the old data-root locations are
never touched and are cleaned by hand.

Keep the proof's run directory short: the worker scratch path grew by
`home/HyperNeo/Workers` versus the old data-root layout, and a long run root
can push Claude's private temp past its socket-path budget (see the length
note in `worker-sandbox.md`).
