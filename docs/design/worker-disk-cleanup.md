# Reclaim the disk that finished workers leave behind

Status: design. Scope: worker worktrees and worker build output.

## Problem

Worker worktrees and build output pile up until the disk is full. Cleaning by hand frees the space, and it fills up again within days.

Four gaps cause it:

1. **Archived worktrees look dirty.** `cleanupOwnedWorktree` (`packages/daemon/src/lib/drivers/work-placement.ts`) keeps a worktree when `git status --ignored` shows anything other than `.DS_Store` or one known `tsbuildinfo` (`generatedWorktreePaths` in `worktree-cleanup-facts.ts`). The daemon itself writes `.claude/settings.local.json` into every Claude worker checkout (`prepareClaudeWorkEnvironment` in `claude-native-writes.ts`). Ignored or not, that file alone makes cleanup answer "uncommitted changes; kept". A probe against `cleanupOwnedWorktree` on a pushed, detached worktree: clean is removed; an ignored settings file, an ignored `node_modules`, or an edited tracked file are all kept. When a repository tracks the settings file, the daemon's `env` write also shows as a real modification.
2. **Archiving in the app skips cleanup.** Cleanup runs only when the daemon archives a session (`archiveCodexThread`, the Claude Desktop archive path, the HyperNeo archive in `family-operations/drivers.ts` and `session-lifecycle.ts`). A session the human archives in Claude Desktop or Codex keeps its worktree forever.
3. **Some finished workers are never archived.** `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) archives a finished todo's worker and keeps it while its matter is still open (`kept_for_reuse`). But when it cannot read the worker's folder it records `worker_folder_unknown` as final and never archives. That is the most common reason a finished worker stays open, mostly for Codex workers.
4. **Rust builds land in each worktree.** Nothing sets `CARGO_TARGET_DIR`, so every checkout grows its own `target/` of several gigabytes.

Today's cleanup also deletes too early. Every archive path calls `releaseWorkerSandbox`, which recursively deletes the worker's `scratch`, before `cleanupOwnedWorktree` reads anything. After removal, or when the checkout is already missing, `finishCleanup` recursively deletes `builds`, `scratch` and `gh-config` without looking inside. Managed clones are removed with a recursive `rm`, which also drops commits reachable only from the clone's reflog. This design closes those paths before it lets cleanup remove more.

## Rule

No path in this design deletes unpushed work, user content or a database. Nothing is deleted until every fact is read. The only file removed without Git proving it is saved is the daemon's own settings file, matched by exact content. Anything else keeps the checkout, with no guessing by name or file type.

## Design

1. **Stop writing into a tracked settings file.** `prepareClaudeWorkEnvironment` skips the write when Git tracks `.claude/settings.local.json` (`git ls-files --error-unmatch`). The worker still gets the same paths in its Runtime Location brief (`workerWorkLocationsBrief`). Codex and SDK workers already get the variables from launch config, not a checkout file.
2. **Read every fact, then delete only what was checked.** One rule in `cleanupOwnedWorktree`, for every caller:
   - **Nothing first.** The Codex, Claude Desktop and HyperNeo archive paths (`archiveCodexThread`, the Claude Desktop archive, `family-operations/drivers.ts`, `archiveResources` in `session-lifecycle.ts`) stop calling `releaseWorkerSandbox` before cleanup. Work folders are handled only inside cleanup, after the planner says remove. The missing-checkout branch of `readCleanupFacts` returns kept instead of calling `finishCleanup`.
   - **Content.** Managed clones read status with `--ignored`, as linked worktrees already do. Any untracked or ignored path keeps the checkout. The `.DS_Store` and `tsbuildinfo` allowances are removed: a name says nothing about content.
   - **Work folders.** If `builds`, `scratch` or `gh-config` (from `workerWorkLocations`) holds anything, the checkout is kept. Git never sees their contents.
   - **History.** A commit counts as saved only when it is reachable from the checkout's `HEAD` (already verified pushed or matched to a landed squash) or from a verified remote ref, the same base today's pushed check uses. Any other commit in the checkout's `HEAD` reflog or its per-worktree refs (`refs/worktree/`, `refs/bisect/`) keeps a linked worktree. For a managed clone, any other commit reachable from any ref (`--all`) or any reflog keeps it, and any stash still keeps it as today. For a branch that cleanup deletes (`dropPublishedSessionBranch`), the same check runs over that branch's reflog first.
   - **Removal.** The checkout belongs to an archived session and is not in use (`folderInUse`), and status is re-read right before removal, as today. Linked worktrees use `git worktree remove` without `--force`. A managed clone is removed as today only after every fact above passed, so it holds only pushed tracked files and verified history. Checked-empty work folders and empty parents are removed with `rmdir`, never recursively, so a file that appears after the check stays and the folder is kept.
3. **Let cleanup accept the daemon's settings file.** After step 2, an untracked or ignored `.claude/settings.local.json` is the one allowed path, and only when its parsed content equals exactly what the daemon writes into an empty file for that folder: `{ env: workerWorkEnvironment(directory) }`. Cleanup re-reads and compares it, unlinks that one file, then removes the checkout as in step 2. Any other key or value, such as a permission the human granted or a sandbox policy, keeps the worktree.
4. **Cargo output outside the worktree.** `workerWorkEnvironment` (`packages/daemon/src/lib/work-locations.ts`) adds `CARGO_TARGET_DIR=<HYPERNEO_BUILDS>/cargo`. All adapters already take their env from this function. It is per worker, not one machine-wide target, because Cargo locks its target directory and parallel workers would wait on each other. Step 3's exact-content check reads the same function, so the new key stays in the match.
5. **Archive the worker when its todo is done and its matter has ended.** `requireNeoWorkerFolder` stops ending the release: with no folder, the release still calls `neo.session.archive` and skips only the probe-session step that needs the folder. That archive reaches cleanup only through step 2. `kept_for_reuse` stays as it is: it already releases when the matter's ask closes.
6. **An hourly sweep for sessions archived anywhere.** A new job `worker.worktree.sweep`, scheduled like `neo.work.driver.refresh` (`scheduleDriverRefresh`, `enqueueUniquePending`) with a one-hour `runAt`. It lists each local desktop adapter's sessions with `includeClosed`. For every archived one whose folder still exists, it calls that adapter's existing archive path, which for an archived session only runs cleanup under step 2. No new delete path and no session-less folders. It then removes empty child folders of the Codex worktree root with `rmdir`.

## Limits

- Cleanup now keeps more than today. A checkout with any untracked or ignored content stays: installed `node_modules`, a Rust `target/`, `.env`, `.DS_Store`, any database. So does one whose work folders are not empty, which includes every worker that built Rust after step 4 and a sandboxed worker whose temporary files remain in `scratch`. Those need a human, or a later design with real ownership evidence.
- Worktrees that already hold a daemon-edited tracked settings file, or a settings file written before a later change to `workerWorkEnvironment`, no longer match exactly and stay kept.
- Build folders whose worktree was already removed some other way stay until removed by hand.
- `releaseWorkerSandbox` calls on failed worker starts and session deletion, and the `--force` release of a worktree whose start failed, are unchanged. They are not archive or sweep paths.
- Migration backups and proof simulators hold databases, so this design deletes neither. Their retention needs its own decision.

## Slices

One PR per step, in step order. Step 2 lands before anything removes more: step 3 makes more checkouts eligible, and steps 5 and 6 archive more.

## Not in scope

Repositories that track large generated results and report folders holding database copies.
