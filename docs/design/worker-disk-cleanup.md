# Reclaim the disk that finished workers leave behind

Status: design. Scope: worker worktrees.

## Problem

Worker worktrees pile up until the disk is full. Cleaning by hand frees the space, and it fills up again within days.

The removal machinery exists. `work.cleanup.sweep` (`packages/daemon/src/lib/work-cleanup/runtime.ts`) runs once a day and on low disk. It lists worker folders, reads each owner's state, asks `work.status` whether a desktop session was archived in the app, fences the release, and archives through `neo.session.archive`. That reaches `cleanupOwnedWorktree` (`packages/daemon/src/lib/drivers/work-placement.ts`). Two things stop it from freeing space:

1. **The daemon's own settings file makes worktrees look dirty.** Cleanup keeps a worktree when `git status --ignored` shows anything other than `.DS_Store` or one known `tsbuildinfo` (`generatedWorktreePaths` in `worktree-cleanup-facts.ts`). The daemon writes `.claude/settings.local.json` into every Claude worker checkout (`prepareClaudeWorkEnvironment`, and `installClaudeNativeWrites` for sandboxed starts, both in `claude-native-writes.ts`). Ignored or not, that file alone answers "uncommitted changes; kept". A probe against `cleanupOwnedWorktree` on a pushed, detached worktree: clean is removed; an ignored settings file, an ignored `node_modules`, or an edited tracked file are all kept. When a repository tracks the file, the write is also a real modification.
2. **Kept is forever.** That answer is recorded as a keep marker (`worktreeKeepMarker`; `protection` in `work-cleanup-worker.ts`), and `protectWorktree` refuses a marked checkout before anything else is read.

Cleanup also deletes before it decides. The archive paths (`archiveCodexThread`, the Claude Desktop archive, the HyperNeo archive in `family-operations/drivers.ts` and `archiveResources` in `session-lifecycle.ts`) call `releaseWorkerSandbox`, which recursively deletes the worker's `scratch`, before `cleanupOwnedWorktree` reads anything. `releaseRemovedWorkerFolders` recursively deletes `builds`, `scratch` and `gh-config` after a removal, when the checkout is already missing, and on session deletion. Managed clones are removed with a recursive `rm`, which drops anything only the clone's own refs, reflogs or object store hold. Making more worktrees removable before fixing that would delete more unchecked data.

## Rule

An exclusive workspace is a disposable checkout assigned to one worker session at creation. Cleanup can remove it as a unit after that session's write access is gone and durable work is safe outside the workspace. Keep the checkout whenever either condition is unproven. Unpushed work, user content and databases must survive cleanup.

## Design

1. **Never write into a tracked settings file.** Both writers resolve their real target first (`resolveSettingsTarget`, following symlinks) and ask Git whether that target is tracked (`git ls-files --error-unmatch`). For an environment-only write, a tracked target is skipped; the worker still gets the paths in its Runtime Location brief (`workerWorkLocationsBrief`). A sandboxed start whose policy target is tracked is refused with that reason, so the policy is never silently dropped.
2. **Delete nothing unchecked.** In `cleanupOwnedWorktree` and its callers:
   - Archive paths stop calling `releaseWorkerSandbox` before cleanup. `releaseWorkerSandbox` and `releaseRemovedWorkerFolders` remove only empty folders, with `rmdir`, so every caller, including session deletion, leaves content in place. Work folders are not part of the checkout decision.
   - Keep existing checkouts and managed clones whose exclusive ownership cannot be established. Leave existing keep markers in place. A failed start can remove a fresh checkout before it grants write access. Once access has been granted, failed starts must pass the same release gates as archive.
3. **Create and release an exclusive workspace.** `work.start` provisions a new linked checkout and records exclusive placement against the session in `work_started_sessions` before granting write access. One session may use it across several turns or todos. Admission rejects attach, reuse by another session and user-selected directories for this mode. The driver must use an OS-enforced write boundary around the checkout and its per-worktree Git metadata. Only the owning runtime and the daemon have write access. A driver that cannot enforce that boundary refuses exclusive mode. An ownership marker, a process scan or a move to a hidden path cannot grant exclusivity.
   - Archive through `neo.session.archive` fences new turns, resumes and daemon writes, including policy refreshes. It lets in-flight daemon writes finish, then stops the owning runtime and its children. The driver confirms their write access is gone, including access through open handles. It holds the filesystem boundary through inspection and removal. Keep the checkout if release is incomplete, the path identity changes or the daemon loses proof of the boundary. A retry must re-establish the same hold before doing anything destructive. A later reopen must use a different checkout once this one has entered release.
   - Confirm durable work before reclaiming the checkout. Keep it on uncommitted tracked changes, hidden index changes or unexplained filesystem entries. Keep the index, admin-directory and filesystem checks on every removal path. Pin `HEAD`, worktree refs and pseudorefs (including `ORIG_HEAD`), both sides of every reflog entry, and any session branch to be dropped to `refs/hyperneo/kept/<worktree>/<commit>` when reachability from verified published refs cannot be established. Keep the checkout and branch if the history cannot be read or the pins cannot be created.
   - Persist deliverables and databases outside the disposable workspace. Unclassified output, a database in the workspace, or an unproven handoff keeps the checkout. Accept regular files containing recognized Finder metadata. Accept Claude settings only if the entire parsed file matches the settings the daemon generated for that workspace, including any daemon-generated policy. A user edit or additional permission keeps the checkout. Build tools may use designated disposable outputs only where their retained outputs and databases are accounted for. There is no deletion based solely on a filename, extension or Git ignore rule.
   - Once the release and preservation gates pass, remove the whole checkout while still holding the boundary. The checked removal can include approved generated content. The shared release helpers never recursively remove a checkout or work folder.
4. **Archive a finished worker whose folder is unknown.** `releaseNeoTodoWorkers` (`packages/daemon/src/lib/neo/todo-release.ts`) records `worker_folder_unknown` as final and never archives. That is the most common reason a finished worker stays open, mostly for Codex workers. `requireNeoWorkerFolder` stops ending the release: the release still calls `neo.session.archive` and skips only the probe-session step that needs the folder. If archive cannot resolve an exclusive workspace and its owner, it leaves the checkout in place. `kept_for_reuse` stays: it already releases when the matter's ask closes.
5. **Run the existing sweep hourly.** `work.cleanup.sweep` reschedules itself an hour later instead of a day. No new job or listing: it already finds sessions archived in the app through `work.status`.

## Limits

- Existing workspaces cannot be promoted to exclusive ones. Shared checkouts, managed clones and checkouts with a keep marker stay protected.
- An exclusive workspace with only Finder metadata or daemon-generated settings is eligible after release. An unexplained file, tracked local edit, user-added permission or database keeps it.
- Non-empty `builds`, `scratch` and `gh-config` folders stay, including the cache folder sandbox setup creates. Freeing them needs its own ownership rule.
- Evidence folders remain under their own sweep rules.
- Migration backups and proof simulators hold databases, so this design deletes neither.

## Deferred

`CARGO_TARGET_DIR` outside the checkout only moves Rust output into `builds`, which step 2 never frees. It waits until build folders have an ownership rule.

## Slices

Land the steps in order. Step 2 lands before anything makes more checkouts removable or archives more. Split step 3 into two PRs. First prove exclusive admission and release for one driver without enabling checkout removal. Then wire preservation checks and whole-checkout removal for that driver. Steps 1, 2, 4 and 5 remain one PR each.

## Proof

Use the isolated daemon and synthetic checkouts through `work.start`, `neo.session.archive` and `work.cleanup.sweep`. Show that a second session and a process outside the owned runtime cannot write to the exclusive checkout. Confirm a live owner can neither be swept nor resume into a checkout during release. After release, prove that a checkout with published work and only Finder metadata and daemon-generated settings is reclaimed. Verify that losing the write boundary, a session with unsaved changes, a user settings edit and a database fixture each keep the checkout. Verify local-only Git history remains recoverable after an eligible checkout is removed.

## Not in scope

Repositories that track large generated results and report folders holding database copies.
