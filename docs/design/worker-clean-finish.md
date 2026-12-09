# Workers finish clean

Checked against dev eea3aa2c79.

## Problem

A worker can finish a todo and leave uncommitted edits, untracked scripts and scratch output in its folder. Nothing stops it. The only check runs at archive: `cleanupOwnedWorktree` (`packages/daemon/src/lib/drivers/work-placement.ts`) sees the dirty folder and keeps it (`WORKTREE_UNSAVED`), but `neo.session.archive` still archives the session. Neo hears about it after the worker is gone, nobody knows what the files were for, and the disk fills.

## Rule

A worker's folder must be clean before its todo is done and before Neo or the daemon archives it. The worker settles everything it left behind: commit what belongs in the PR, delete scratch, and ask Neo about anything it cannot decide.

**Scope.** Both gates apply only to a worker the daemon started (`workStartedSessionReads.startedByUs`, which reads `work_started_sessions`; the gates call it directly for every caller, because `readStartedByUs` in `neo.session.archive` skips the lookup and returns `true` for a human) whose folder is a checkout the daemon created for it: a linked worktree under a managed worker root (the same root check `cleanupOwnedWorktree` makes before it reports `The worktree is outside its managed root`) or a managed clone marked `.git/hyperneo-source-checkout`. An in-place or direct start (`request.inPlace`, `worktreeMode: 'direct'`) runs in the human's own folder; its `node_modules`, `.env` and build output are the human's, so it is `not_owned` and passes. So is the human's own HyperNeo session in `worktreeMode: 'worktree'`: its worktree sits under a root cleanup also manages (`lookupWorktreeBaseDir`), but the daemon did not start it as a worker, so it is never gated or frozen.

**Clean** means the status `linkedCleanupStatus` (`lib/drivers/work-placement.ts`) reads is empty (`git --no-optional-locks` with its `core.*` pins, untracked and ignored files included; both gates call that function, so the read never takes the index lock and works on a frozen `.git`), or `readGeneratedPaths(git, folder, status, true)` (`lib/drivers/worktree-cleanup-facts.ts`) accepts every remaining entry: a genuine Finder `.DS_Store`, a regular file under 2 MB; never the `tsbuildinfo`. Ignored files count. Dependencies and build output belong in the Build output folder (`HYPERNEO_BUILDS`), so an ignored `node_modules` or `dist` in an owned checkout is a leftover too.

`.claude/settings.local.json` is the daemon's file, not a worker leftover, but only while it is exactly what the daemon wrote. Its content cannot be rebuilt for comparison, because the env write merges into existing settings and the sandbox policy keeps the user's secret denials. So each settings write in `lib/drivers/claude-native-writes.ts` (the four `writeAtomic` calls on the settings path: in `install`, its sibling refresh, `readClaudeWorkerSandbox` and `prepareClaudeWorkEnvironment`) also records the SHA-256 of the bytes it wrote in the daemon's own data folder, `work/settings/<workerWorkKey(folder)>.sha256` (`lib/work-locations.ts`, the same key as the worker's `builds` and `scratch` folders). It is outside the checkout and outside Git's admin folders: cleanup accepts only Git's own entries in a worktree's admin folder (`readExpandedWorktreeHistory`, `lib/drivers/worktree-cleanup-facts.ts`), so a record there would keep every worktree. Cleanup deletes the record after it removes the checkout. Several of those writes merge the file's current content, so a write updates the record only when the file was absent before writing (the daemon then wrote it from nothing, so there is no edit to bless), or when the bytes it found still hash to the current record. Otherwise it writes the file but leaves the record alone. It never creates a missing record (see Rollout). A worker edit then never matches again, even after later daemon writes merge it in, and stays a leftover until the worker or Neo settles it. The gates skip the file only when Git reports it untracked or ignored and its current bytes hash to that record. Otherwise it is a leftover: a worker edit, or any tracked change (a tracked file is never the daemon's to write; `worker-disk-cleanup.md` step 1).

**Rollout.** The daemon writes an empty record when it creates a checkout, before any settings write, so every checkout created after this ships has one. A checkout with no record at all predates the change: the daemon has no baseline for it, so the gates treat it as `not_owned` and today's cleanup handles it. No existing checkout is ever blocked by the rollout.

**Recovery.** A sandboxed worker cannot delete the settings file (the sandbox policy denies writes to it). When the only leftover is an edited settings file, Neo can settle it with one small operation, `work.folder.settings.reset {ref}`, routed to the owning daemon like `work.folder.status`: the daemon deletes the file and rewrites it with its normal write, which finds no file and records a fresh hash. Keeping the edit instead means committing nothing and asking the human, as for any other leftover.

These gates decide only that the worker settled what it left. Whether cleanup later removes the checkout stays `cleanupOwnedWorktree`'s decision; its handling of that settings file belongs to `worker-disk-cleanup.md`.

## Design

### 1. One status read, on the worker's own daemon

A read-only operation `work.folder.status {ref}` is routed like `work.status` (`lib/drivers/work-operations.ts`): it runs locally or is forwarded with `forwardWork` to the daemon that owns the worker. There it reads the worker's folder and returns one of:
- `clean`;
- `leftovers: [paths]` (first 20, plus a count);
- `gone`: the folder no longer exists;
- `not_git`: the folder exists and `git rev-parse --is-inside-work-tree` says it is not a checkout;
- `not_owned`: the folder is not a checkout the daemon created for this worker (see Scope), or it predates the change (see Rollout).

Anything else (no route, ambiguous folder, a Git error, a forward that fails) is an error. Callers fail closed on errors.

### 2. Done gate

One pure gate, `requireWorkerFolderClean(plan, folder)` in `lib/neo/todo-completion.ts`, next to `requireNeoTodoMayFinish`:
- the patch does not take the todo to `done`, the todo has no worker, or the folder is `clean`, `gone`, `not_git` or `not_owned`: pass;
- otherwise the patch becomes `state: 'blocked'`, `finishedAt: null`, `blockedBy: 'worktree'` (a new `NeoTodoBlocker`), with `blockedReason` `worktree_dirty: <n> files left: <paths>` or `worktree_unreadable: <error>`.

It runs in one place: `decideTodoState` (`lib/neo/todo-state.ts`), on the final patch, before it picks the next todo to start. Every write of `done` passes there (see the list below), whether it comes as a `done` judgement or as a `done` patch. `TodoStateFacts` gains the folder status, and a missing one blocks as `worktree_unreadable`, so no path can skip the gate.

The status read is async, so each path that can write `done` reads it before its database write and passes it in:
- `neo.todo.edit` and `neo.todo.done`, through the mutation commit (`storage/repositories/neo-todo-mutation-commit.ts`);
- the runner's `recompute` (`lib/neo/todo-runner.ts`), for a pack's `done` judgement and for the `done` patch from `planNeoTodoCheck`;
- a plan breakdown worker's report, where `recordBreakdown` (`storage/repositories/neo-matter-repository.ts`) finishes the job through `updateTodo`. A dirty folder does not lose the report: its steps are recorded, and only the job stays blocked by `worktree`.

That is the whole list. At runtime a todo's state is written only by the private `writeTodo` in `neo-matter-repository.ts` (a new todo starts as `todo`). Its callers are:
- `updateTodo`, `recompute`, `commitState` and `claimStart`: they write what `decideTodoState` returns, so the gate covers them. Only the three paths above hand them a `done`;
- `queueBreakdown` and `restartBreakdown`: they write only `todo`;
- `restoreTodo`: it brings back a removed todo without `decideTodoState`. Today `planNeoTodoEdit` lets that edit also carry `done`, which would skip the gate. A restore always gives the todo new work, so `planNeoTodoEdit` refuses `done` in the same edit (`restore_with_done`), and `restoreTodo` never writes `done`.

`worktree` joins the blockers `decideTodoState` holds (`failure`, `stalled`, `held`, `waiting`, `check`, `environment`), so a worktree-blocked todo stays blocked until the recheck below finishes it, instead of falling back to `doing`.

**Back to the worker.** On a new block the runner sends the reason and file list to the worker with its existing `proceed(todoId, message)`.

**Recheck, with or without a pack check.** The runner's sweep reads `work.folder.status` for every todo blocked by `worktree`. A pure `planWorktreeRecheck(todo, folder, checkResult)` decides: still dirty or unreadable, stay blocked; clean and the todo has no check, `done` with the evidence or report it already has; clean and it has a check, `done` only if the check passes again now, else the normal check blocker.

### 3. Archive gate

`neo.session.archive` checks the folder on its local route, which is the owning daemon because remote archives are forwarded there. There is no caller exception: the human, Neo and the todo release all get the same answer. A folder that is `not_owned`, `gone` or `not_git` skips every step below; the daemon never freezes the human's own folder.

The check is serialized so the worker cannot write between the read and the archive. On the owning daemon, for that session, in order:
1. take a per-session archive lock; while it is held, `work.send` and `work.start` refuse that session with `archiving`;
2. require the session idle (`work.status` not busy); otherwise refuse `in_use`;
3. freeze the checkout: walk it with `lstat` and never follow a symlink, so a link's target outside the checkout is never recorded. Never change a mode by path: for each recorded directory or regular file, `open` it with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (plus `O_DIRECTORY` for a directory), `fstat` the descriptor, and only if its device and inode equal what the walk recorded, `fchmod` that descriptor. A symlink swapped in at the last component fails the open (`ELOOP`); a directory swapped for a link higher up opens a different inode and fails the comparison; either refuses the archive (`identity_changed`) after restoring what was already changed. So the freeze only ever changes the mode of an inode the walk saw inside the checkout. Symlinks, devices, FIFOs and sockets are skipped. A file the daemon cannot open for reading also refuses. A writable file whose `fstat` link count is higher than the number of its links the walk found also has a name outside the checkout. The freeze leaves the mode of such a shared file alone and adds the path to the leftovers of step 6, so the archive is refused until the worker replaces the file with its own copy. A second `fstat` after each `fchmod` catches a link added in between: the bit is put back and the file counts as shared. Links changed while the freeze runs are a named limit, below. This does not refuse ordinary checkouts: managed clones are made with `--no-hardlinks`, Git objects have no write bit to clear, links between two paths inside the checkout are all counted, and dependencies linked from a package store are ignored files, so already leftovers. With this, clear the write bits on every other directory and file in it that has one, record which entries changed, and record the device and inode of every entry. The changed-bits record, with the worker's ref and folder, is written to the daemon's data folder (`work/freeze/<workerWorkKey(folder)>`) before the first `chmod`. A freeze of a checkout that already has a record (a daemon that died mid-archive, or a retry) adds to that record instead of replacing it, so a later restore puts back every bit cleared by any attempt; the record is deleted only after a restore completes or the checkout is removed. A managed clone's `.git` folder is frozen with the rest, so nothing can change its index or refs either; reading status needs no writes;
4. after the freeze, require that no process of the user can still write to a recorded entry: no descriptor open for writing and no memory mapping whose device and inode is in the step-3 set. A working folder or a read-only descriptor does not count, because it cannot write to a frozen checkout; an idle worker's own agent process keeps the checkout as its working folder, so counting it would refuse every open worker. Matching by inode, not path, also finds a descriptor opened through a hard link outside the checkout, even after that link is removed. Otherwise restore the bits and refuse `in_use` with each holder's PID and command, so the worker can stop it; the daemon never kills a process it cannot prove is the worker's;
5. read the folder status;
6. clean, with no shared file from step 3: archive while still holding the lock; the checkout stays frozen until removal. Leftovers, a shared file or an error: restore the recorded write bits, refuse `worker_folder_dirty` with the file list; the session stays open. If the archive itself fails, restore the bits too;
7. release the lock.

Why the order is sound without tracking processes the daemon does not own (Codex and Claude Desktop own their workers' processes, and a detached one may sit anywhere):
- a write needs either a new open, which fails after step 3 because nothing in the checkout is writable, or a writable descriptor or a mapping opened earlier;
- one still open at step 4 refers to a recorded inode, whatever path opened it, so it is found and refuses the archive. One closed before step 4 wrote before step 5, so the status read sees its file;
- so, apart from the limits named below, nothing can change the checkout between step 5 and the removal below, which never makes the whole tree writable again.

This is one new reader next to `folderInUse` (`lib/drivers/work-placement.ts`), which matches by path today. On macOS it reads `lsof -u <uid> -F pfaDi` (every descriptor and mapping with its access, device and inode); on Linux it `stat`s each `/proc/<pid>/fd/*` and `cwd`, reads the access from `/proc/<pid>/fdinfo/*`, and reads the device and inode fields of `/proc/<pid>/maps`. A failed process read refuses, as `folderInUse` does today. Cleanup never unfreezes the checkout in place. `cleanupOwnedWorktree` verifies a frozen linked worktree as it does today: its Git reads and its kept-ref writes touch only the Git admin and common folders, which are outside the work tree and not frozen. Its one removal call, `git worktree remove --force` in the exclusive remove callback, becomes, still under the cleanup lease:
1. check for holders by recorded device and inode again, this time counting working folders and read-only descriptors too, as cleanup does today; any holder keeps the folder (`in_use`);
2. `rename` the still-frozen checkout to a hidden sibling name in the same managed root (`.<name>.trash-<random>`), which frees the original path at once. A same-parent rename needs write access only to the managed root, not to the frozen directory (moving it under another parent would need that, and fails). The new name is not secret: a process can list the parent or hold a handle into the tree, so step 4 does not rely on it;
3. delete that worktree's own admin folder (`.git/worktrees/<name>`, the `own` path cleanup already resolves), as `git worktree remove` would;
4. delete the tree bottom-up without ever thawing it as a whole: for each directory, deepest first, make that one directory writable, remove its entries, and `rmdir` it. A file is unlinked; a subdirectory a late holder created there is frozen at once and joins the same bottom-up delete before its parent is retried. Only one directory is writable at a time, and only until it is gone. A holder that slipped in after step 1 (a directory handle or a working folder inside the tree) can at most add an entry to that one directory while it is writable; the entry makes `rmdir` fail, and the step unlinks again and retries. Once a directory is removed, creating anything through a handle to it fails with `ENOENT`, so nothing it held can leave a file. Unlinked files that a holder still has open are not in the tree and are freed when it closes them. After a bounded number of retries the step refreezes: it clears that directory's write bit first, so no new entry can appear in it, then walks every surviving descendant top-down and clears each write bit, freezing a directory before reading its entries, so anything created below during the walk is reached by it. A shared file a holder linked in is left alone here too, by the same link count and with the same limit; its bytes live on under the outside name, and the next sweep only unlinks it. The rest of the `.trash-` tree stays frozen for the next sweep, which resumes the same bottom-up delete. Apart from a file counted as shared, nothing in the tree is left writable when a sweep ends.

A folder cleanup keeps stays frozen and readable. If a human unarchives that session, the daemon restores the recorded write bits before it resumes, so it never resumes into a read-only folder. A managed clone has no removal path today (`readCleanupFacts` returns no `remove` for it, so `runOwnedWorktreeCleanup` keeps it as `WORKTREE_EXCLUSIVITY_UNPROVEN`); it stays frozen and kept. Cleanup skips `fetchCanonicalBranches` for a frozen clone and returns that same `WORKTREE_EXCLUSIVITY_UNPROVEN` answer directly, so the fetch never throws into `worktreeUnverified`, which the release would treat as pending forever. Removing clones stays with `worker-disk-cleanup.md`.

**Crash between freeze and archive.** At start, before it accepts `work.send` or `work.start` or resumes a session, the daemon reads `work.status` for each freeze record's worker. If the session is not archived, the archive never finished, so it restores the recorded bits and deletes the record. If it is archived, the folder stays frozen. An unreadable status changes nothing: the next start checks again, and any later archive attempt reuses the record and either finishes or restores.

**Starting a worker beside a frozen clone.** A sandboxed start rewrites the settings of every sibling clone (`install`, `lib/drivers/claude-native-writes.ts`), which would fail on a frozen one and fail the start. `install` skips a sibling that has a freeze record; the first sandboxed start after its bits are restored refreshes it again. Step 3 runs in the same queue as `install`, so a sibling cannot freeze in the middle of a refresh.

Outside this contract: a process running as another user or as root, one that restores the write bits itself, and one that deliberately swaps a checkout directory for a symlink and back while the freeze lists it. Node has no `openat`, so listing is by path; per-entry identity checks stop every single swap, but not that swap-and-back timed to the listing. The existing `cleanupOwnedWorktree` recheck at removal still keeps the folder if either writes.

**Limit: hard links changed during a freeze.** A file that already has an outside name keeps its mode as long as no process changes its links while the freeze or refreeze runs. The link count and the `fchmod` are separate calls, so a process that changes links at that moment can get past the count:
- it makes a new outside link to one of the checkout's own files. The new name shares that file, so it is read-only until the recorded bits are restored, and stays read-only if the link was made after the second `fstat` and the archive succeeds;
- it renames, or removes and re-creates, a checkout link to a file that already has an outside name, so the walk counts the same link twice. That outside file can then turn read-only too. The old name normally no longer opens, so the archive refuses and restores the bits; only links moved back and forth in step with the freeze avoid that.

Only the mode is affected: the freeze never changes a file's content.

**Limit: a writable descriptor handed over during the holder check.** Step 4 reads processes one after another, not in one instant. A process that opened a file for writing before the freeze can hand that descriptor to another process, by passing it or by forking, and close its own copy between the two reads. Neither is then reported, and the receiver can still write to that one file after step 5, so a clean folder can be archived and then change. Before it removes anything, cleanup checks for every holder and reads the status again, so it keeps the folder while the descriptor is open or once the change shows; the change is lost only if the same handover also slips past that second check.

An archive done in another app's own UI (Codex, Claude Desktop) never reaches the daemon, so the daemon cannot refuse it. `cleanupOwnedWorktree` keeps that folder as today.

The todo release (`releaseNeoTodoWorkers`, `lib/neo/todo-release.ts`) treats that refusal as pending (`archive_refused`) and retries on each sweep. Today a dirty folder is not pending: the archive succeeds, cleanup keeps the folder (`WORKTREE_UNSAVED`), the release counts it released, and `unsavedWorkReport` wakes Neo at once with the folder. A pending release wakes Neo only after 24 hours (`pending.since`). So the first time a worker's archive is refused for leftovers, the release sends the file list to the worker with `work.send` and wakes Neo with the same list, both at once and once; the 24-hour wake stays as the escalation if the worker does not settle it. This covers files created after `done`.

The cleanup sweep (`work.cleanup.sweep`, `lib/work-cleanup/runtime.ts`) also archives workers already archived in their app (Codex, Claude Desktop). There `work.send` cannot reach the worker. A `worker_folder_dirty` refusal is counted as kept with that reason, listed with the unsaved folders in the sweep's existing Neo digest (`workCleanupAttention`), and retried on the next run; the refusal restores its write bits as any refusal does, so the folder is neither archived nor left frozen until it is clean.

### 4. What the worker does with the list

Commit and push what belongs in the PR. Delete scratch and in-checkout dependencies. For anything it cannot decide, ask Neo (`report` kind `question`); Neo asks the human if needed. Then do what the answer says: commit it, move it to the human's report folder, or delete it. There is no "finish dirty" override.

### 5. Coding pack guidance

`packages/prompts/src/neo/packs/coding/worker-rules.md` gains one rule:

> Put throwaway scripts and output in the Scratch folder from your Runtime Location, and build output in the Build output folder, never in the checkout. Before you report done, delete scratch and leave the checkout with nothing uncommitted, untracked or ignored. The daemon will not finish the todo or archive you until it is clean.

`workerWorkLocationsBrief` (`lib/work-locations.ts`) drops "(used for TMPDIR only when sandboxing is on)" from the Scratch line. Rule 7 (keep checks worth repeating) is unchanged: those scripts are committed.

## Not in scope

- Removing the Scratch and Build output folders. Existing work-cleanup rules own them.
- A tracked file the daemon itself modifies. `worker-disk-cleanup.md` step 1 stops those writes.

## Proof

Isolated daemon, synthetic repo and worker, plus a second isolated daemon that owns a remote worker:
- mark a todo done with an untracked file, an edited tracked file and an ignored `scratch.log`: it stays blocked by `worktree` with all three, and the worker receives the list;
- clean it: the next sweep marks it `done`, for a todo with a check and one without;
- add a file after `done`: the release's archive and a human's archive are both refused and the session stays open;
- start a write in the worker during an archive: the send is refused with `archiving`, or the archive is refused `in_use`; the folder is never archived dirty;
- a detached process outside the checkout that writes an absolute path inside it every second: once frozen, its new opens fail; one that opened a writable descriptor and a shared mapping before the freeze, including through a hard link outside the checkout that it then removed, makes the archive refuse `in_use` with its PID, on macOS and Linux; with it stopped, the archive succeeds and no file appears afterwards; a refused archive restores the write bits exactly;
- a clean linked worktree after archive: a detached writer by absolute path fails throughout verification and removal, because the tree stays frozen until it is renamed away; a holder found at removal keeps the folder;
- a managed clone: archived clean, then kept frozen by cleanup without a fetch, and its release counts as released, not pending;
- a todo whose pack check passes in the runner with leftovers in the folder, once as a judgement and once as a `planNeoTodoCheck` patch: `decideTodoState` blocks it by `worktree`;
- a plan breakdown worker reports its steps with leftovers in its folder: the steps are recorded, the job is blocked by `worktree`, and it becomes `done` once the folder is clean;
- an edit that restores a removed todo with a new target and also says `done`: it is refused with `restore_with_done` and the todo stays removed; without `done` it is restored as `todo`;
- an idle, still-open HyperNeo worker and Claude Desktop worker, each with its live agent process in a clean checkout, and a shell sitting in it: the archive succeeds, and none of them can create a file there after the freeze;
- the human's own `worktreeMode: 'worktree'` session: archive neither refuses nor freezes it;
- unarchiving a kept, frozen worker restores its write bits before it resumes;
- a sandboxed worker started beside a frozen, archived clone of the same project: the start succeeds and the frozen clone is unchanged;
- the daemon is killed after the freeze and before the archive: after restart the still-open session's folder has its original write bits, its record is gone and its next turn can write; a clone already archived at that point stays frozen;
- a tracked symlink in the checkout pointing to a file outside it: the freeze leaves that file's mode unchanged;
- a committed file hard-linked to a path outside the checkout, linked in either direction: the archive refuses `worker_folder_dirty` naming it, and, with no links changing during the freeze, the outside file's mode is unchanged; after the worker replaces it with a copy, the archive succeeds. Two paths inside the checkout linked to each other freeze and archive normally;
- a new outside link made to a checkout file between its first `fstat` and its `fchmod`: the second `fstat` sees it, the bit is put back, and the archive refuses `worker_folder_dirty`;
- an outside file linked into the tree during the bottom-up delete, before any refreeze starts: its mode and content are unchanged after the delete and after a refreeze;
- a frozen managed clone with an edited, an untracked and an ignored file: the status read lists all three and leaves `.git/index` unchanged;
- a file replaced by a symlink to an outside file between the walk and its `fchmod`, and a directory replaced by such a link: the archive refuses `identity_changed`, restores every bit, and the outside file's mode is unchanged;
- the daemon stops between freeze and restore, and the status is unreadable at the next start: the next archive attempt reuses the record, and a refusal then restores every bit both attempts cleared;
- a worker already archived in its app with leftovers: the sweep lists it in its digest every run and never leaves it frozen;
- a worktree-blocked todo stays blocked across runner sweeps and its worker gets the list once;
- a process that opens a directory handle and a working folder inside the checkout after cleanup's holder recheck: during the bottom-up delete its creates either fail or are removed on retry, a subdirectory it creates is frozen and deleted too, and after a refreeze every surviving entry except a file counted as shared is read-only; after each `rmdir` they fail with `ENOENT`, and nothing remains;
- a worker whose archive is refused for leftovers receives the file list within one release sweep, not after 24 hours;
- the remote worker's status is read on its own daemon; a failed forward blocks instead of passing;
- a checkout created before rollout (no record) passes; a worker's settings edit settled by Neo's discard is rewritten and passes; a deleted settings file rewritten by the daemon passes;
- the daemon's settings file, in env form and in sandbox policy form, and a Finder `.DS_Store` alone do not block; a `tsbuildinfo` does; so does the settings file after the worker edits it, including after a later sibling refresh merges that edit, and after it is added to Git and changed;
- an in-place start with `node_modules` and `.env` in the human's folder: done and archive both pass.
