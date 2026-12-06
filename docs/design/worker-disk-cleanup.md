# Reclaim the disk that finished workers leave behind

Status: design. Scope: worker worktrees.

## Problem

Worker worktrees pile up until the disk is full. Cleaning by hand frees the space, and it fills up again within days.

The removal machinery exists. `work.cleanup.sweep` (`packages/daemon/src/lib/work-cleanup/runtime.ts`) runs once a day and on low disk. It lists worker folders, reads each owner's state, asks `work.status` whether a desktop session was archived in the app, fences the release, and archives through `neo.session.archive`. That reaches `cleanupOwnedWorktree` (`packages/daemon/src/lib/drivers/work-placement.ts`). Two things stop it from freeing space:

1. **The daemon's own settings file makes worktrees look dirty.** Cleanup keeps a worktree when `git status --ignored` shows anything other than `.DS_Store` or one known `tsbuildinfo` (`generatedWorktreePaths` in `worktree-cleanup-facts.ts`). The daemon writes `.claude/settings.local.json` into every Claude worker checkout (`prepareClaudeWorkEnvironment`, and `installClaudeNativeWrites` for sandboxed starts, both in `claude-native-writes.ts`). Ignored or not, that file alone answers "uncommitted changes; kept". A probe against `cleanupOwnedWorktree` on a pushed, detached worktree: clean is removed; an ignored settings file, an ignored `node_modules`, or an edited tracked file are all kept. When a repository tracks the file, the write is also a real modification.
2. **Kept is forever.** That answer is recorded as a keep marker (`worktreeKeepMarker`; `protection` in `work-cleanup-worker.ts`), and `protectWorktree` refuses a marked checkout before anything else is read.

Cleanup also deletes before it decides. The archive paths (`archiveCodexThread`, the Claude Desktop archive, the HyperNeo archive in `family-operations/drivers.ts` and `archiveResources` in `session-lifecycle.ts`) call `releaseWorkerSandbox`, which recursively deletes the worker's `scratch`, before `cleanupOwnedWorktree` reads anything. `releaseRemovedWorkerFolders` recursively deletes `builds`, `scratch` and `gh-config` after a removal, when the checkout is already missing, and on session deletion. Managed clones are removed with a recursive `rm`, which drops anything only the clone's own refs, reflogs or object store hold. Making more worktrees removable before fixing that would delete more unchecked data.

## Rule

A disposable workspace belongs to exactly one worker session. Nothing in it is deleted until that session is released: stopped with its writers, and barred from reopening. Then, with results and unpushed work saved and databases kept outside it, the whole workspace is removed, generated files included. A workspace whose ownership or safe release cannot be proven is kept. An in-memory lease, a rename or a process scan alone proves nothing: a probe wrote into a renamed checkout after its final clean scan, and Git still read it as clean.

## Design

1. **Never write into a tracked settings file.** Both writers resolve their real target first (`resolveSettingsTarget`, following symlinks) and ask Git whether that target is tracked (`git ls-files --error-unmatch`). For an environment-only write, a tracked target is skipped; the worker still gets the paths in its Runtime Location brief (`workerWorkLocationsBrief`). A sandboxed start whose policy target is tracked is refused with that reason, so the policy is never silently dropped.
2. **Delete nothing unchecked.** In `cleanupOwnedWorktree` and its callers:
   - Archive paths stop calling `releaseWorkerSandbox` before cleanup. `releaseWorkerSandbox` and `releaseRemovedWorkerFolders` remove only empty folders, with `rmdir`, so every caller, including session deletion, leaves content in place. Work folders are not part of the checkout decision.
   - Managed clones are kept. Their local-only history cannot be ruled out cheaply, so cleanup no longer removes them.
   - Saved: tracked or staged edits, untracked files Git does not ignore, and index entries marked assume-unchanged or skip-worktree (`git ls-files -v`) are unsaved work and keep the workspace. Ignored content is generated and goes with the workspace, so the ignored-path check and its `.DS_Store` and `tsbuildinfo` allowances are removed. Databases belong outside the workspace, in the worker's `builds` folder, and the Runtime Location brief (`workerWorkLocationsBrief`) gains a line saying so. An untracked or ignored file with the SQLite header keeps the workspace. The existing index and admin-folder checks (`canRemoveExpandedWorktree`) stay on every path.
   - History: removing a linked worktree deletes its own `HEAD`, `ORIG_HEAD`, reflog and per-worktree refs. Before removal, every commit those name, including both sides of each reflog entry, that is not reachable from a remote-tracking ref gets a ref `refs/hyperneo/kept/<worktree>/<commit>` in the main repository. A session branch that cleanup drops (`dropPublishedSessionBranch`) is handled the same way. History is then never lost, only moved; the objects already live in the shared store, so this costs no space.
   - Keep markers are preserved as they are.
3. **One owner, released before removal.**
   - Admission: a workspace records its owning session when it is created. Starting, resuming or attaching any other session to that folder is refused at admission, on every start path.
   - Release follows the end of the owning session (archived by HyperNeo or in the app) or of the workspace, never the end of a todo: one native thread can span todos.
   - Release fences new turns, resumes and daemon policy refreshes (`installClaudeNativeWrites` rewrites sibling workers' settings), records the released state so admission refuses reopening that session or attaching any session to the folder, and drains every process with a working directory or open file inside the workspace (`folderInUse(path, true)`).
   - A fence and a process scan still miss a host process that opens the path after the scan. So the driver then puts an OS-enforced write boundary around the checkout and its per-worktree Git metadata, and holds it through inspection and deletion. Only inside that boundary does cleanup save history, check for unsaved work and run `git worktree remove` without `--force`.
   - A session that cannot be stopped, a process that stays, an adapter that cannot refuse a reopen, a driver that cannot enforce the write boundary, or a workspace with no recorded single owner keeps the workspace.
4. **Archive a finished worker whose folder is unknown.** `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) records `worker_folder_unknown` as final and never archives. That is the most common reason a finished worker stays open, mostly for Codex workers. `requireNeoWorkerFolder` stops ending the release: the release still calls `neo.session.archive` and skips only the probe-session step that needs the folder. That archive ends the session, and only that end reaches the checkout, through steps 2 and 3. `kept_for_reuse` stays: it already releases when the matter's ask closes.
5. **Run the existing sweep hourly.** `work.cleanup.sweep` reschedules itself an hour later instead of a day. No new job or listing: it already finds sessions archived in the app through `work.status`.

## Limits

- Cleanup keeps any workspace with unsaved work or a database, any managed clone, and any workspace created before admission recorded its single owner. Removing those needs a human.
- A workspace whose session cannot be stopped or barred from reopening, or whose driver cannot hold an OS write boundary, is kept until it can.
- Worktrees already marked as kept stay kept. So do worktrees with a daemon-edited tracked settings file.
- Non-empty `builds`, `scratch` and `gh-config` folders stay, including the cache folder sandbox setup creates. Freeing them needs its own ownership rule.
- Evidence folders, which the sweep already removes on its own rules, and the `--force` release of a worktree whose start failed are unchanged.
- Migration backups and proof simulators hold databases, so this design deletes neither.

## Deferred

`CARGO_TARGET_DIR` outside the checkout only moves Rust output into `builds`, which step 2 never frees. It waits until build folders have an ownership rule.

## Test

A pushed worker workspace that holds only ignored generated files (`.DS_Store`, the daemon's `.claude/settings.local.json`, `node_modules`) is removed through archive and sweep. While it is owned, a second session is refused; after release, the owning session cannot be reopened. The same workspace with an unsaved edit, a database file, a live process inside, or no recorded owner is kept.

## Slices

One PR per step, in step order. Step 2 lands before anything makes more checkouts removable or archives more.

## Not in scope

Repositories that track large generated results and report folders holding database copies.
