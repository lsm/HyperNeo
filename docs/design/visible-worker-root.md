# Workers work in a visible folder; the hidden folder is the program's

Status: proposal, 2026-12-19, tracked in #13940. Design only; no code in this PR. Paths without a prefix are under `packages/daemon/src/`.

## Why

HyperNeo's hidden data folder (`getDataDir()` in `lib/data-dir.ts`, `~/.hyperneo` by default) holds what the daemon itself owns: the database, the embedding model, program backups, credentials, settings and configuration. Workers and Neo also write and read there today: worktrees, builds, scratch, read mirrors and Neo's own session folder. The two kinds of file get mixed up, and anything a worker shows the human from there cannot be previewed, because previews refuse every hidden folder under home (`lib/artifacts/file-policy.ts`, the `homeRelative.startsWith('.')` check).

The rule this design sets: hidden means program only. Workers and Neo use one visible worker root and nothing under the hidden folder. The preview rule then needs no exception. This replaces the approach in #13938, which would have opened previews into the hidden folder.

## What uses the hidden folder today

Worker and Neo paths, measured on `dev`:

| What | Path under the data folder | Set in |
|---|---|---|
| New worktrees a worker makes (`HYPERNEO_WORKTREES`) | `worktrees/` | `lib/work-locations.ts` |
| Build output (`HYPERNEO_BUILDS`) | `work/builds/<key>/` | `lib/work-locations.ts` |
| Scratch, `TMPDIR` and cache in the sandbox | `work/scratch/<key>/` | `lib/work-locations.ts`, `lib/drivers/worker-sandbox.ts` |
| Exclusive worker worktrees | `worktrees/exclusive/` | `lib/drivers/exclusive-worker-workspace.ts` |
| HyperNeo session worktrees | `projects/<key>/worktrees/` | `lib/worktree-path-utils.ts` |
| Claude Desktop prepared worktrees | `claude-worktrees/<repo>/<id>/` | `lib/drivers/claude-desktop-adapter.ts` |
| Copilot worktrees | `data/copilot-workers/worktrees/` | `lib/rpc-handlers/family-operations/drivers.ts`, `lib/drivers/copilot-adapter.ts` |
| Neo's read-only repository mirror | `worktrees/<owner>/<repo>/neo-read/` | `lib/neo/packs/coding/read-checkout-path.ts` |
| Neo's session folder (Neo home clone, nightly reviews) | `Neo/` | `lib/neo/folder.ts`; read by `lib/neo/service.ts`, `lib/neo/front-session.ts`, `lib/neo/operations.ts`, `lib/operations/database-catalog.ts`, `lib/neo/packs/coding/project-mirror.ts`, `lib/neo/packs/coding/home/github.ts`, `lib/rpc-handlers/index.ts` and the find root in `lib/rpc-handlers/family-operations/drivers.ts` |
| Handoff drafts a worker writes before sending | `handoffs/<session>/drafts/` | `lib/handoffs/outbox.ts` (`handoffDraftDirectory`), granted in `lib/agent/query-options-builder.ts` |
| Legacy todo evidence | `work/evidence/<todo>/result.md` | `lib/work-locations.ts` |

The worker brief prints the first three paths into every task under "Runtime Location" (`workerWorkLocationsBrief`), and `packages/prompts/src/neo/packs/coding/worker-rules.md` tells workers to use them. The prompts name no hidden path directly, so they need no change.

New todos no longer get a hidden evidence path (`docs/design/drop-hidden-evidence.md`). `todoEvidenceFile` remains only to read and redact old checks, so nothing new is written there.

## The visible worker root

One fixed folder: `~/HyperNeo/Workers`. It does not follow the configured workspace path, because that setting may name a hidden folder, which previews refuse. Its layout keeps today's subfolder names, so each change is a base swap:

```
~/HyperNeo/Workers/
  Neo/                 Neo's session folder
  worktrees/           HYPERNEO_WORKTREES, exclusive/, <owner>/<repo>/neo-read/
  projects/<key>/worktrees/
  claude-worktrees/<repo>/<id>/
  copilot-worktrees/
  work/builds/<key>/   HYPERNEO_BUILDS
  work/scratch/<key>/  scratch, TMPDIR, cache
  handoffs/<session>/drafts/
```

`Workers` is HyperNeo's name in that folder; matters use other names. Reports for the human still go in the human's folder (`neoUserFolder` in `lib/neo/folder.ts`), as today.

`workerRoot()` sits beside `getDataDir()` and returns `join(homedir(), 'HyperNeo', 'Workers')`. Test daemons already run with their own `HOME`, so they stay isolated.

## What stays hidden

Everything the program writes for itself: the database and its folder, config, credentials and keys (`auth.json`, local and agent credentials, the provider key, setup token), `skills/`, `skill-plugins/`, `sdk/`, `neo-packs/`, the embedding model cache, sockets and `runtime.json`, `desktop/` worker status, the Claude Desktop helper, the Codex app-server bridge and `oap/`. Three worker-adjacent items stay hidden on purpose:

- `work/gh-config/<key>/`, the sandbox's `GH_CONFIG_DIR`, holds GitHub credentials.
- `work/scratch-owners/` is the daemon's record of who owns each scratch folder.
- `data/copilot-workers/` itself is the Copilot CLI's session state, written by that program. Only its worktrees move.

## Previews

No change to `file-policy.ts`. A hidden folder under home is never previewed, and that is now correct: nothing a worker or Neo makes lives there. Anything in `~/HyperNeo` previews under the existing rules, and the secret list still blocks `.env`, `.git`, keys and databases anywhere. Close #13938 as replaced by this design.

## Folders other programs own

These stay where their program puts them. They are hidden, so previews refuse them, and that is correct:

- Codex worktrees under `~/.codex/worktrees`. Codex Desktop keeps its own worktrees there, and the adapter maps them back to their project from that folder (`codexProjectFolder`).
- Claude Code transcripts under `~/.claude/projects`.
- The Copilot CLI's own state, as above.

A worker in those programs still gets the Runtime Location brief, so its builds and scratch go to the visible root.

## Existing files

Worker files are not moved or deleted. New work goes to the new root; old folders stay until their work ends. Neo's folder is the one thing that moves, once.

- Recorded worktrees keep their recorded paths, so cleanup must still accept the old roots. `lib/work-cleanup/runtime.ts` lists its roots literally; it adds the new ones next to the old ones. The `cleanupOwnedWorktree` callers pass roots derived from the base that step 2 swaps, so each one must list the old root explicitly:
  - `lib/session/session-lifecycle.ts` derives the project root from `lookupWorktreeBaseDir(project)`. `lookupWorktreeBaseDir` gains a projects-base parameter, and the call passes both `workerRoot()/projects` and `getDataDir()/projects`, plus both `worktrees` roots. Without that, an archived session's old worktree is "outside its project root; kept". The sweep in `lib/work-cleanup/runtime.ts` hands those sessions back to the same call, so they would never be removed.
  - `lib/drivers/claude-desktop-adapter.ts` passes `claude-worktrees` under both roots.
  - `lib/drivers/copilot-adapter.ts` passes the new and old Copilot worktree folders.
  - `lib/drivers/codex-desktop-adapter.ts` keeps `~/.codex/worktrees`, which does not move.

  A later removal-only PR drops the old roots once they are empty.
- Builds and scratch are released by `removeWorkFolder` (`lib/drivers/worker-sandbox.ts`). It refuses any folder whose parent doesn't resolve to `getDataDir()/work/<category>`, so a plain base swap would make every release throw. Each category gets its own expected parent: `builds` and `scratch` under `workerRoot()/work`, `gh-config` under `getDataDir()/work`. Until step 4, release also removes the same key's old `builds` and `scratch` folders, checked against the data folder as today.
- The old Neo read mirror is a cache. The new path is cloned on first use. The human may delete the old mirror by hand.
- Legacy evidence stays readable where it is.

### Moving Neo's folder

Leaving Neo in the hidden folder would keep everything Neo writes unpreviewable, so existing installs move too. The move is one awaited step, `moveNeoFolder` in `lib/neo/folder.ts`. `setupRPCHandlers` (`lib/rpc-handlers/index.ts`) calls it right after `createNeoService`, for two reasons:

- It must finish before `new NeoHomeRepository(...)` and the nightly `reportFolder` read Neo's folder. Both capture the path when they are built, and both come before the `fileNeoSessions` call.
- It must sit outside the `NODE_ENV !== 'test'` block that holds `ensureNeoProject` and `fileNeoSessions`, so a verify daemon (started with `NODE_ENV=test`) runs it.

The step:

- The old folder is `join(getDataDir(), 'Neo')`, the path today's `neoFolderPath()` returns. That covers installs that set `HYPERNEO_DATA_DIR`. The new folder is `~/HyperNeo/Workers/Neo`.
- It acts only when Neo's root session is recorded at the old folder. It decides from what is on disk, so a start after a crash finishes the job:
  - old folder present, new folder missing: rename, then update the record;
  - old folder missing, new folder present: the rename already happened, so only update the record;
  - both present: change nothing and log a warning naming both, for the human to merge by hand.
- After a rename, it awaits the update of the root session's `workspacePath`. If that update fails, it renames the folder back, so the record and the disk agree for this run. The front session's `executionProjectPath` follows from the record in `fileNeoSessions`, as it does today.
- It waits while a Neo home conflict card is open. The card's id is derived from the home folder (`homeConflictBinding` in `lib/neo/home/conflict-binding.ts`), and saving the answer checks it against `home.root` (`lib/neo/home/conflicts.ts`, `lib/neo/packs/coding/home/repository.ts`). It runs on a later start. Whether a conflict card is button-only depends only on its cause, not on the folder. `reportHomeConflict` (`lib/neo/home/conflicts.ts`) opens the card with `cause: NEO_HOME_CONFLICT`, and `hasButtonOnlyBinding` (`lib/neo/button-only-card.ts`) returns true for that cause without reading any folder. So a deferred move keeps that protection.
- If the rename fails (for example across disks), nothing is refiled and Neo keeps working where it is. The daemon logs a warning naming both folders, so the human can move it by hand.

The SDK transcript is safe. On the next turn, `recoverSDKSessionFile` (`lib/sdk-session-file-manager.ts`) finds the transcript under the session's recorded `sdkOriginPath`, or by id, and copies it under the new folder. The original transcript stays where it was. Links to nightly reviews written before the move name the old path; those were already unpreviewable.

Readers take Neo's folder from Neo's root session row (`workspace_path`) instead of the `neoFolderPath()` constant, so a deferred or refused move leaves every reader on the old folder. That includes `ensureNeoProject`, which today creates and registers the constant's folder. Otherwise it would create an empty new folder next to the old one. The constant only names the folder for a new Neo session.

## Change plan

1. **Neo's folder from its record** (refactor, no behaviour change). `inNeoProject` (`lib/operations/database-catalog.ts`), the find root (`lib/drivers/hyperneo-adapter.ts` via `drivers.ts`), `lib/neo/operations.ts`, `lib/neo/packs/coding/project-mirror.ts`, the Neo home root and the nightly report folder (`lib/rpc-handlers/index.ts`, `lib/neo/packs/coding/home/github.ts`) and `ensureNeoProject` (`lib/neo/folder.ts`) read the Neo root session's folder. `lib/neo/front-session.ts` already does; `lib/neo/service.ts` keeps the constant only to create a new Neo session. Estimate: 9 files, 45 lines, 70 test lines.
2. **Worker paths to the visible root.** Add `workerRoot()`. Swap the base in `work-locations.ts`, `exclusive-worker-workspace.ts`, `worktree-path-utils.ts`, `read-checkout-path.ts`, the Claude Desktop destination and the Copilot worktree folder. `createNeoReadCheckoutSync` (`lib/neo/packs/coding/read-checkout-sync.ts`) takes `dataDir` for both the mirror path and its containment check. That parameter becomes the worker root, default `workerRoot()`. `handoffDraftDirectory` takes the worker root instead of the data folder at its three callers (`query-options-builder.ts`, `lib/handoffs/outbox.ts`, `lib/handoffs/publish-text.ts`); the rest of the handoff outbox stays hidden. Add `workerRoot()` to the SDK's `getAdditionalDirectories()` (`lib/agent/query-options-builder.ts`), which grants the data folder today, so writes to builds and scratch don't prompt under `default` or `acceptEdits`. Give `removeWorkFolder` its expected parent per category and release the old builds and scratch. Add the new roots to cleanup next to the old ones, including the explicit old roots at the three `cleanupOwnedWorktree` callers. Update about 19 test files that assert these paths, the `worker-sandbox` verify proof, and add a verify journey showing a worker's screenshot in `Workers/` previews and a finished sandbox releasing its folders. Estimate: 17 files, 85 lines, 210 test lines.
3. **Move Neo's folder.** `neoFolderPath()` returns `Workers/Neo`, and `moveNeoFolder` does the one-time rename and refile above. Add a verify journey: a test daemon with a configured `HYPERNEO_DATA_DIR` and Neo at the old folder starts, Neo's folder is renamed, the Neo home and report folder use the new path, and Neo's next turn resumes its conversation. Unit tests cover the three disk states and the rollback. Estimate: 3 files, 55 lines, 130 test lines.
4. **Delete the old roots** from cleanup and release, after the human confirms they are empty. Removal only. Estimate: 6 files, 15 lines, 30 test lines.
