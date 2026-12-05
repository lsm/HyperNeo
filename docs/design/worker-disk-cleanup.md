# Reclaim the disk that finished workers leave behind

Status: design. Scope: worker worktrees, worker build output, migration backups, proof simulators.

## Problem

Worker worktrees, build output, database backups and proof simulators pile up until the disk is full. Cleaning by hand frees the space, and it fills up again within days.

Five gaps cause it:

1. **Archived worktrees look dirty.** `cleanupOwnedWorktree` (`packages/daemon/src/lib/drivers/work-placement.ts`) keeps a worktree when `git status --ignored` shows anything other than `.DS_Store` or one known `tsbuildinfo` (`generatedWorktreePaths` in `worktree-cleanup-facts.ts`). The daemon itself writes `.claude/settings.local.json` into every Claude worker checkout (`prepareClaudeWorkEnvironment` in `claude-native-writes.ts`). Ignored or not, that file alone makes cleanup answer "uncommitted changes; kept". So does an installed `node_modules`. A probe against `cleanupOwnedWorktree` on a pushed, detached worktree: clean is removed; an ignored settings file, an ignored `node_modules`, or an edited tracked file are all kept. When a repository tracks the settings file, the daemon's `env` write also shows as a real modification.
2. **Archiving in the app skips cleanup.** Cleanup runs only when the daemon archives a session (`archiveCodexThread`, the Claude Desktop archive path, `session-lifecycle.ts`). A session the human archives in Claude Desktop or Codex keeps its worktree forever.
3. **Some finished workers are never archived.** `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) archives a finished todo's worker and keeps it while its matter is still open (`kept_for_reuse`). But when it cannot read the worker's folder it records `worker_folder_unknown` as final and never archives. That is the most common reason a finished worker stays open, mostly for Codex workers.
4. **Rust builds land in each worktree.** Nothing sets `CARGO_TARGET_DIR`, so every checkout grows its own `target/` of several gigabytes.
5. **Backups and proof simulators have no useful limit.** Large databases keep up to three full stream-copied migration backups (`STREAM_COPY_KEEP_MAX` in `storage/backup-copy.ts`). Workers create one-off iOS proof simulators and nothing deletes them.

## Rule

Never delete unpushed work or a database. Cleanup still goes through `cleanupOwnedWorktree`, which refuses unpushed commits, stashes, submodules, folders in use and real edits. Each change below only widens what counts as "nothing to lose", or adds one more caller.

## Design

1. **The daemon's own files are not work.**
   - `generatedWorktreePaths` also accepts `.claude/settings.local.json` when it is untracked or ignored, and an ignored top-level or nested `node_modules/` directory (same device, no symlinks, no `.git` inside, as `readGeneratedPaths` checks today). Every other ignored file still counts as dirty, so a local `.env` or database keeps the worktree.
   - `prepareClaudeWorkEnvironment` skips the write when Git tracks the settings file (`git ls-files --error-unmatch`). The worker still gets the same paths in its Runtime Location brief (`workerWorkLocationsBrief`). Codex and SDK workers already get the variables from launch config, not a checkout file.
2. **An hourly sweep for sessions archived anywhere.** A new job `worker.worktree.sweep`, scheduled like `neo.work.driver.refresh` (`scheduleDriverRefresh`, `enqueueUniquePending`) with a one-hour `runAt`. It lists each local desktop adapter's sessions with `includeClosed`. For every archived one whose folder still exists, it calls that adapter's existing archive path, which already runs only `cleanupOwnedWorktree` when the session is archived. The sweep takes no new delete path and no session-less folders. It then removes empty child folders of the Codex worktree root.
3. **Archive the worker when its todo is done and its matter has ended.** `requireNeoWorkerFolder` stops ending the release: with no folder, the release still calls `neo.session.archive` and skips only the probe-session step that needs the folder. The worktree, if any, is then the sweep's job. `kept_for_reuse` stays as it is: it already releases when the matter's ask closes.
4. **Cargo output outside the worktree.** `workerWorkEnvironment` (`packages/daemon/src/lib/work-locations.ts`) adds `CARGO_TARGET_DIR=<HYPERNEO_BUILDS>/cargo`. All adapters already take their env from this function. The builds folder is already removed with the worktree (`releaseWorkerWorkFolders`), so no extra sweep. It is per worker, not one machine-wide target, because Cargo locks its target directory and parallel workers would wait on each other.
5. **Retention.**
   - Backups: stream-copied migration backups keep only the newest verified copy. Rotation still runs only after the new copy is published (`rotateStreamBackupsInBackground`), so there is always one good backup. Small databases keep the current three.
   - Proof simulators: the worker brief tells workers to name a simulator they create `HyperNeo Proof <todo id>`. The hourly sweep deletes a shut-down simulator with that prefix whose todo is done or removed (`xcrun simctl delete <udid>`). Simulators without the prefix, including the human's, are never touched.

## Slices

Each item is one PR in this order: 1, 4, 3, 2, 5. Items 1 and 4 are a few lines each and stop most new leaks. Item 2 also clears the old ones.

## Not in scope

Repositories that track large generated results, report folders holding database copies, and Codex's own leftover empty folders beyond the sweep's removal. Those are fixed in their own repositories or by hand.
