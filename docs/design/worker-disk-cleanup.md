# Reclaim the disk that finished workers leave behind

Status: design. Scope: worker worktrees and worker build output.

## Problem

Worker worktrees and build output pile up until the disk is full. Cleaning by hand frees the space, and it fills up again within days.

Four gaps cause it:

1. **Archived worktrees look dirty.** `cleanupOwnedWorktree` (`packages/daemon/src/lib/drivers/work-placement.ts`) keeps a worktree when `git status --ignored` shows anything other than `.DS_Store` or one known `tsbuildinfo` (`generatedWorktreePaths` in `worktree-cleanup-facts.ts`). The daemon itself writes `.claude/settings.local.json` into every Claude worker checkout (`prepareClaudeWorkEnvironment` in `claude-native-writes.ts`). Ignored or not, that file alone makes cleanup answer "uncommitted changes; kept". A probe against `cleanupOwnedWorktree` on a pushed, detached worktree: clean is removed; an ignored settings file, an ignored `node_modules`, or an edited tracked file are all kept. When a repository tracks the settings file, the daemon's `env` write also shows as a real modification.
2. **Archiving in the app skips cleanup.** Cleanup runs only when the daemon archives a session (`archiveCodexThread`, the Claude Desktop archive path, `session-lifecycle.ts`). A session the human archives in Claude Desktop or Codex keeps its worktree forever.
3. **Some finished workers are never archived.** `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) archives a finished todo's worker and keeps it while its matter is still open (`kept_for_reuse`). But when it cannot read the worker's folder it records `worker_folder_unknown` as final and never archives. That is the most common reason a finished worker stays open, mostly for Codex workers.
4. **Rust builds land in each worktree.** Nothing sets `CARGO_TARGET_DIR`, so every checkout grows its own `target/` of several gigabytes.

## Rule

No path in this design deletes unpushed work, user content or a database. Every removal goes through `cleanupOwnedWorktree`, which refuses unpushed commits, stashes, submodules, folders in use and any file it cannot prove disposable. A file counts as disposable only with positive evidence that the daemon produced it, never because of its name.

## Design

1. **Stop leaving the daemon's settings file behind.**
   - `prepareClaudeWorkEnvironment` skips the write when Git tracks the settings file (`git ls-files --error-unmatch`). The worker still gets the same paths in its Runtime Location brief (`workerWorkLocationsBrief`). Codex and SDK workers already get the variables from launch config, not a checkout file.
   - `readGeneratedPaths` accepts an untracked or ignored `.claude/settings.local.json` only when its parsed content equals exactly what the daemon writes into an empty file for that folder: `{ env: workerWorkEnvironment(directory) }`. Any other key or value, such as a permission the human granted or a sandbox policy, keeps the worktree. Every other ignored path, including `node_modules/`, still counts as dirty.
2. **An hourly sweep for sessions archived anywhere.** A new job `worker.worktree.sweep`, scheduled like `neo.work.driver.refresh` (`scheduleDriverRefresh`, `enqueueUniquePending`) with a one-hour `runAt`. It lists each local desktop adapter's sessions with `includeClosed`. For every archived one whose folder still exists, it calls that adapter's existing archive path, which already runs only `cleanupOwnedWorktree` when the session is archived. The sweep takes no new delete path and no session-less folders. It then removes empty child folders of the Codex worktree root.

   Cleanup refuses a checkout when it or any of its work folders (`builds`, `scratch`, `gh-config` from `workerWorkLocations`) holds a database file, ignored or not. Today that path removes managed clones without looking at ignored files (`readCleanupFacts` runs clone status without `--ignored`), and `releaseWorkerWorkFolders` removes the work folders without any Git check. The check is one more fact in `readCleanupFacts`, `holdsDatabase`, and `planOwnedWorktreeCleanup` keeps the checkout when it is true. It therefore covers the sweep, step 3 and the archives that run today. A database file is one whose name ends in `.db`, `.sqlite`, `.sqlite3`, `-wal`, `-shm` or `-journal`, or whose first 16 bytes are the SQLite header. The walk does not follow symlinks; an unreadable entry counts as a database. A kept checkout stays for the human.
3. **Archive the worker when its todo is done and its matter has ended.** `requireNeoWorkerFolder` stops ending the release: with no folder, the release still calls `neo.session.archive` and skips only the probe-session step that needs the folder. The worktree, if any, is then the sweep's job. `kept_for_reuse` stays as it is: it already releases when the matter's ask closes.
4. **Cargo output outside the worktree.** `workerWorkEnvironment` (`packages/daemon/src/lib/work-locations.ts`) adds `CARGO_TARGET_DIR=<HYPERNEO_BUILDS>/cargo`. All adapters already take their env from this function. The builds folder is already removed with the worktree (`releaseWorkerWorkFolders`). It is per worker, not one machine-wide target, because Cargo locks its target directory and parallel workers would wait on each other. Step 1's exact-content check reads the same function, so the new key stays in the match.

## Limits

- Worktrees that already hold a daemon-edited tracked settings file, a settings file with other keys, or an installed `node_modules` stay kept. So does a settings file written before a later change to `workerWorkEnvironment`, because it no longer matches exactly. Removing them needs a human or a later design with real ownership evidence.
- Build folders whose worktree was already removed some other way stay until removed by hand.
- Migration backups and proof simulators hold databases, so this design deletes neither. Their retention needs its own decision.

## Slices

Each is one PR in this order: 1, the `holdsDatabase` fact from step 2, 4, 3, the sweep. Item 1 stops new settings edits first; the database fact lands before anything archives more.

## Not in scope

Repositories that track large generated results and report folders holding database copies.
