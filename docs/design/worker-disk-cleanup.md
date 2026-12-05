# Reclaim the disk that finished workers leave behind

Status: design. Scope: worker worktrees.

## Problem

Worker worktrees pile up until the disk is full. Cleaning by hand frees the space, and it fills up again within days.

The removal machinery exists. `work.cleanup.sweep` (`packages/daemon/src/lib/work-cleanup/runtime.ts`) runs once a day and on low disk. It lists worker folders, reads each owner's state, asks `work.status` whether a desktop session was archived in the app, fences the release, and archives through `neo.session.archive`. That reaches `cleanupOwnedWorktree` (`packages/daemon/src/lib/drivers/work-placement.ts`). Two things stop it from freeing space:

1. **The daemon's own settings file makes worktrees look dirty.** Cleanup keeps a worktree when `git status --ignored` shows anything other than `.DS_Store` or one known `tsbuildinfo` (`generatedWorktreePaths` in `worktree-cleanup-facts.ts`). The daemon writes `.claude/settings.local.json` into every Claude worker checkout (`prepareClaudeWorkEnvironment`, and `installClaudeNativeWrites` for sandboxed starts, both in `claude-native-writes.ts`). Ignored or not, that file alone answers "uncommitted changes; kept". A probe against `cleanupOwnedWorktree` on a pushed, detached worktree: clean is removed; an ignored settings file, an ignored `node_modules`, or an edited tracked file are all kept. When a repository tracks the file, the write is also a real modification.
2. **Kept is forever.** That answer is recorded as a keep marker (`worktreeKeepMarker`; `protection` in `work-cleanup-worker.ts`), and `protectWorktree` refuses a marked checkout before anything else is read.

Cleanup also deletes before it decides. The archive paths (`archiveCodexThread`, the Claude Desktop archive, the HyperNeo archive in `family-operations/drivers.ts` and `archiveResources` in `session-lifecycle.ts`) call `releaseWorkerSandbox`, which recursively deletes the worker's `scratch`, before `cleanupOwnedWorktree` reads anything. `releaseRemovedWorkerFolders` recursively deletes `builds`, `scratch` and `gh-config` after a removal, when the checkout is already missing, and on session deletion. Managed clones are removed with a recursive `rm`, which drops anything only the clone's own refs, reflogs or object store hold. Making more worktrees removable before fixing that would delete more unchecked data.

## Rule

No path deletes unpushed work, user content or a database. Nothing is deleted until every fact is read and confirmed again on a path no other writer knows. The only file removed without Git proving it is saved is the daemon's settings file, matched by exact content. No guessing by name or file type. Anything unproven is kept.

## Design

1. **Never write into a tracked settings file.** Both writers resolve their real target first (`resolveSettingsTarget`, following symlinks) and ask Git whether that target is tracked (`git ls-files --error-unmatch`). For an environment-only write, a tracked target is skipped; the worker still gets the paths in its Runtime Location brief (`workerWorkLocationsBrief`). A sandboxed start whose policy target is tracked is refused with that reason, so the policy is never silently dropped.
2. **Delete nothing unchecked.** In `cleanupOwnedWorktree` and its callers:
   - Archive paths stop calling `releaseWorkerSandbox` before cleanup. `releaseWorkerSandbox` and `releaseRemovedWorkerFolders` remove only empty folders, with `rmdir`, so every caller, including session deletion, leaves content in place. Work folders are not part of the checkout decision.
   - Managed clones are kept. Their local-only history cannot be ruled out cheaply, so cleanup no longer removes them.
   - Content: any untracked or ignored path keeps a linked worktree, and the `.DS_Store` and `tsbuildinfo` allowances are removed. Any index entry marked assume-unchanged or skip-worktree (`git ls-files -v`) also keeps it. The existing index, admin-folder and filesystem checks (`canRemoveExpandedWorktree`, `readGeneratedPaths`, `folderInUse`, the fresh re-check) stay on every path.
   - History: removing a linked worktree deletes its own `HEAD`, `ORIG_HEAD`, reflog and per-worktree refs. Before removal, every commit those name, including both sides of each reflog entry, that is not reachable from a remote-tracking ref gets a ref `refs/hyperneo/kept/<worktree>/<commit>` in the main repository. A session branch that cleanup drops (`dropPublishedSessionBranch`) is handled the same way. History is then never lost, only moved; the objects already live in the shared store, so this costs no space.
   - Stable through deletion: cleanup moves the checkout with `git worktree move` to a fresh hidden name in the same root, then reads `folderInUse`, status, the index flags and step 3's settings content again on the moved path. Any difference moves it back and keeps it. Otherwise it unlinks the settings file if step 3 accepts it and runs `git worktree remove` without `--force`.
   - Keep markers are preserved as they are.
3. **Accept the daemon's settings file.** After step 2, an untracked or ignored `.claude/settings.local.json` is the one allowed path, and only when its parsed content equals exactly `{ env: workerWorkEnvironment(directory) }`, what the daemon writes into an empty file. Any other key or value, such as a permission the human granted or a sandbox policy, keeps the worktree.
4. **Archive a finished worker whose folder is unknown.** `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) records `worker_folder_unknown` as final and never archives. That is the most common reason a finished worker stays open, mostly for Codex workers. `requireNeoWorkerFolder` stops ending the release: the release still calls `neo.session.archive` and skips only the probe-session step that needs the folder. That archive reaches the checkout only through step 2. `kept_for_reuse` stays: it already releases when the matter's ask closes.
5. **Run the existing sweep hourly.** `work.cleanup.sweep` reschedules itself an hour later instead of a day. No new job or listing: it already finds sessions archived in the app through `work.status`.

## Limits

- Cleanup keeps more than today: any checkout with untracked or ignored content (`node_modules`, a Rust `target/`, `.env`, `.DS_Store`, any database), any managed clone, and any sandboxed Claude worker whose settings file holds a policy. Removing those needs a human or a later design with ownership evidence.
- Worktrees already marked as kept stay kept. So do worktrees with a daemon-edited tracked settings file or a settings file written before a later change to `workerWorkEnvironment`.
- Non-empty `builds`, `scratch` and `gh-config` folders stay, including the cache folder sandbox setup creates. Freeing them needs its own ownership rule.
- Evidence folders, which the sweep already removes on its own rules, and the `--force` release of a worktree whose start failed are unchanged.
- Migration backups and proof simulators hold databases, so this design deletes neither.

## Deferred

`CARGO_TARGET_DIR` outside the checkout only moves Rust output into `builds`, which step 2 never frees. It waits until build folders have an ownership rule.

## Slices

One PR per step, in step order. Step 2 lands before anything makes more checkouts removable or archives more.

## Not in scope

Repositories that track large generated results and report folders holding database copies.
