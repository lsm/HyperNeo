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

No path in this design deletes unpushed work, user content or a database. Content is removed only when the daemon can prove it is its own; anything else keeps the checkout. There is no guessing by file type.

## Design

1. **Stop leaving the daemon's settings file behind.**
   - `prepareClaudeWorkEnvironment` skips the write when Git tracks the settings file (`git ls-files --error-unmatch`). The worker still gets the same paths in its Runtime Location brief (`workerWorkLocationsBrief`). Codex and SDK workers already get the variables from launch config, not a checkout file.
   - `generatedWorktreePaths` accepts an untracked or ignored `.claude/settings.local.json` only when its parsed content equals exactly what the daemon writes into an empty file for that folder: `{ env: workerWorkEnvironment(directory) }`. Any other key or value, such as a permission the human granted or a sandbox policy, keeps the worktree.
2. **Read every fact before deleting anything.** One rule in `cleanupOwnedWorktree`, for every caller:
   - Managed clones read status with `--ignored`, like linked worktrees already do. Any untracked or ignored path other than the exact settings file from step 1 and today's `.DS_Store` and `tsbuildinfo` allowance keeps the checkout.
   - The worker's work folders (`builds`, `scratch`, `gh-config` from `workerWorkLocations`) are a fact too: if any of them is not empty, the checkout is kept. Git never sees their contents, so nothing proves them disposable.
   - Nothing is deleted until the planner says remove. The adapters' archive paths call `releaseWorkerSandbox` (which deletes `scratch`) only after `cleanupOwnedWorktree` removed the checkout. The missing-checkout branch of `readCleanupFacts` returns kept instead of calling `finishCleanup`, so a vanished checkout never takes its work folders with it.
3. **An hourly sweep for sessions archived anywhere.** A new job `worker.worktree.sweep`, scheduled like `neo.work.driver.refresh` (`scheduleDriverRefresh`, `enqueueUniquePending`) with a one-hour `runAt`. It lists each local desktop adapter's sessions with `includeClosed`. For every archived one whose folder still exists, it calls that adapter's existing archive path, which for an archived session only runs cleanup under step 2. No new delete path and no session-less folders. It then removes empty child folders of the Codex worktree root.
4. **Archive the worker when its todo is done and its matter has ended.** `requireNeoWorkerFolder` stops ending the release: with no folder, the release still calls `neo.session.archive` and skips only the probe-session step that needs the folder. The worktree, if any, is then the sweep's job. `kept_for_reuse` stays as it is: it already releases when the matter's ask closes.
5. **Cargo output outside the worktree.** `workerWorkEnvironment` (`packages/daemon/src/lib/work-locations.ts`) adds `CARGO_TARGET_DIR=<HYPERNEO_BUILDS>/cargo`. All adapters already take their env from this function. It is per worker, not one machine-wide target, because Cargo locks its target directory and parallel workers would wait on each other. Step 1's exact-content check reads the same function, so the new key stays in the match.

## Limits

- A checkout with any other ignored or untracked content stays: installed `node_modules`, a Rust `target/`, local `.env` files, any database. So does one whose work folders are not empty, which includes every worker that built Rust after step 5 and a sandboxed worker whose temporary files remain in `scratch`. Those need a human, or a later design with real ownership evidence.
- Worktrees that already hold a daemon-edited tracked settings file, or a settings file written before a later change to `workerWorkEnvironment`, no longer match exactly and stay kept.
- Build folders whose worktree was already removed some other way stay until removed by hand.
- Migration backups and proof simulators hold databases, so this design deletes neither. Their retention needs its own decision.

## Slices

Each is one PR in this order: 1, 2, 5, 4, 3. Step 1 stops new settings edits; step 2 lands before anything archives more.

## Not in scope

Repositories that track large generated results and report folders holding database copies.
