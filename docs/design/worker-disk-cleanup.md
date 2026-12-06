# Reclaim the disk that finished workers leave behind

Status: design. Scope: worker worktrees.

## Problem

Worker worktrees pile up until the disk is full. Cleaning by hand frees the space, and it fills up again within days.

The removal machinery exists. `work.cleanup.sweep` (`packages/daemon/src/lib/work-cleanup/runtime.ts`) runs once a day and on low disk. It lists worker folders, reads each owner's state, asks `work.status` whether a desktop session was archived in the app, fences the release, and archives through `neo.session.archive`. That reaches `cleanupOwnedWorktree` (`packages/daemon/src/lib/drivers/work-placement.ts`). Two things stop it from freeing space:

1. **The daemon's own settings file makes worktrees look dirty.** Cleanup keeps a worktree when `git status --ignored` shows anything other than `.DS_Store` or one known `tsbuildinfo` (`generatedWorktreePaths` in `worktree-cleanup-facts.ts`). The daemon writes `.claude/settings.local.json` into every Claude worker checkout (`prepareClaudeWorkEnvironment`, and `installClaudeNativeWrites` for sandboxed starts, both in `claude-native-writes.ts`). Ignored or not, that file alone answers "uncommitted changes; kept". A probe against `cleanupOwnedWorktree` on a pushed, detached worktree: clean is removed; an ignored settings file, an ignored `node_modules`, or an edited tracked file are all kept. When a repository tracks the file, the write is also a real modification.
2. **Kept is forever.** That answer is recorded as a keep marker (`worktreeKeepMarker`; `protection` in `work-cleanup-worker.ts`), and `protectWorktree` refuses a marked checkout before anything else is read.

Cleanup also deletes before it decides. The archive paths (`archiveCodexThread`, the Claude Desktop archive, the HyperNeo archive in `family-operations/drivers.ts` and `archiveResources` in `session-lifecycle.ts`) call `releaseWorkerSandbox`, which recursively deletes the worker's `scratch`, before `cleanupOwnedWorktree` reads anything. `releaseRemovedWorkerFolders` recursively deletes `builds`, `scratch` and `gh-config` after a removal, when the checkout is already missing, and on session deletion. Managed clones are removed with a recursive `rm`, which drops anything only the clone's own refs, reflogs or object store hold. Making more worktrees removable before fixing that would delete more unchecked data.

## Rule

No path deletes unpushed work, user content or a database. Nothing is deleted unless HyperNeo holds exclusive write ownership of the folder from the last check through deletion. The only files removed without Git proving them saved are routine tool output: Finder's `.DS_Store` and Claude's `.claude/settings.local.json` when its content is exactly what the daemon wrote. Any other file, including anything else under `.claude`, is kept. Anything unproven is kept.

## Design

1. **Never write into a tracked settings file.** Both writers resolve their real target first (`resolveSettingsTarget`, following symlinks) and ask Git whether that target is tracked (`git ls-files --error-unmatch`). For an environment-only write, a tracked target is skipped; the worker still gets the paths in its Runtime Location brief (`workerWorkLocationsBrief`). A sandboxed start whose policy target is tracked is refused with that reason, so the policy is never silently dropped.
2. **Delete nothing unchecked.** In `cleanupOwnedWorktree` and its callers:
   - Archive paths stop calling `releaseWorkerSandbox` before cleanup. `releaseWorkerSandbox` and `releaseRemovedWorkerFolders` remove only empty folders, with `rmdir`, so every caller, including session deletion, leaves content in place. Work folders are not part of the checkout decision.
   - Managed clones are kept. Their local-only history cannot be ruled out cheaply, so cleanup no longer removes them.
   - Content: any untracked or ignored path other than step 3's keeps a linked worktree, and the `tsbuildinfo` allowance is removed. Any index entry marked assume-unchanged or skip-worktree (`git ls-files -v`) also keeps it. The existing index, admin-folder and filesystem checks (`canRemoveExpandedWorktree`, `readGeneratedPaths`, `folderInUse`, the fresh re-check) stay on every path.
   - History: removing a linked worktree deletes its own `HEAD`, `ORIG_HEAD`, reflog and per-worktree refs. Before removal, every commit those name, including both sides of each reflog entry, that is not reachable from a remote-tracking ref gets a ref `refs/hyperneo/kept/<worktree>/<commit>` in the main repository. A session branch that cleanup drops (`dropPublishedSessionBranch`) is handled the same way. History is then never lost, only moved; the objects already live in the shared store, so this costs no space.
   - Exclusive ownership through deletion: renaming the checkout and re-reading does not stop a writer that already found the folder; a probe wrote into a renamed checkout after its final clean scan, and Git removal still read it as clean. So cleanup removes a checkout only when its owning session is archived, so HyperNeo starts and resumes nothing there, and `folderInUse(path, true)` finds no live process with a working directory or open file inside it. It then reads status, the index flags and step 3's files again, unlinks the files step 3 accepts and runs `git worktree remove` without `--force`. An owner that is not archived, an unreadable process list or any change keeps the checkout.
   - Keep markers are preserved as they are.
3. **Accept routine tool files.** After step 2, two untracked or ignored paths are allowed:
   - `.DS_Store` at any depth, which Finder writes.
   - `.claude/settings.local.json`, when the daemon owns it and its parsed content equals what the daemon writes: `{ env: workerWorkEnvironment(directory) }` for an environment-only start, or, when the worktree's native-writes marker is present, the policy the daemon computes from that marker's roots. Any other key or value, such as a permission or setting the human added, keeps the worktree. Other files under `.claude` are not exempt.
4. **Archive a finished worker whose folder is unknown.** `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) records `worker_folder_unknown` as final and never archives. That is the most common reason a finished worker stays open, mostly for Codex workers. `requireNeoWorkerFolder` stops ending the release: the release still calls `neo.session.archive` and skips only the probe-session step that needs the folder. That archive reaches the checkout only through step 2. `kept_for_reuse` stays: it already releases when the matter's ask closes.
5. **Run the existing sweep hourly.** `work.cleanup.sweep` reschedules itself an hour later instead of a day. No new job or listing: it already finds sessions archived in the app through `work.status`.

## Limits

- Cleanup keeps more than today: any checkout with untracked or ignored content beyond step 3's files (`node_modules`, a Rust `target/`, `.env`, any database) and any managed clone. Removing those needs a human or a later design with ownership evidence.
- A checkout whose owner is not archived, or that a live process is using, is kept until a later sweep finds it idle.
- Worktrees already marked as kept stay kept. So do worktrees with a daemon-edited tracked settings file or a settings file written before a later change to `workerWorkEnvironment`.
- Non-empty `builds`, `scratch` and `gh-config` folders stay, including the cache folder sandbox setup creates. Freeing them needs its own ownership rule.
- Evidence folders, which the sweep already removes on its own rules, and the `--force` release of a worktree whose start failed are unchanged.
- Migration backups and proof simulators hold databases, so this design deletes neither.

## Deferred

`CARGO_TARGET_DIR` outside the checkout only moves Rust output into `builds`, which step 2 never frees. It waits until build folders have an ownership rule.

## Test

A pushed worker worktree that holds only `.DS_Store` files and the daemon-written `.claude/settings.local.json` is removed when its session is archived and the sweep runs. The same worktree with a human-added permission in that file, an extra file under `.claude`, an unpushed edit, a database file, or a live process inside it is kept.

## Slices

One PR per step, in step order. Step 2 lands before anything makes more checkouts removable or archives more.

## Not in scope

Repositories that track large generated results and report folders holding database copies.
