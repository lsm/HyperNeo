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
| Neo's session folder (Neo home clone, nightly reviews) | `Neo/` | `lib/neo/folder.ts`, `lib/rpc-handlers/index.ts` |
| Legacy todo evidence | `work/evidence/<todo>/result.md` | `lib/work-locations.ts` |

The worker brief prints the first three paths into every task under "Runtime Location" (`workerWorkLocationsBrief`), and `packages/prompts/src/neo/packs/coding/worker-rules.md` tells workers to use them. The prompts name no hidden path directly, so they need no change.

New todos no longer get a hidden evidence path (`docs/design/drop-hidden-evidence.md`). `todoEvidenceFile` remains only to read and redact old checks, so nothing new is written there.

## The visible worker root

One folder: `Workers/` inside the human's HyperNeo folder (`neoUserFolder` in `lib/neo/folder.ts`), `~/HyperNeo/Workers` by default. It follows the configured workspace path, so one setting moves both. Its layout keeps today's subfolder names, so each change is a base swap:

```
~/HyperNeo/Workers/
  Neo/                 Neo's session folder (new installs)
  worktrees/           HYPERNEO_WORKTREES, exclusive/, <owner>/<repo>/neo-read/
  projects/<key>/worktrees/
  claude-worktrees/<repo>/<id>/
  copilot-worktrees/
  work/builds/<key>/   HYPERNEO_BUILDS
  work/scratch/<key>/  scratch, TMPDIR, cache
```

`Workers` is HyperNeo's name in that folder; matters use other names. Reports for the human still go in `~/HyperNeo/<matter>/`, as today.

`workerRoot()` sits beside `getDataDir()` and reads the same resolved workspace setting `neoUserFolder` uses, including the `--workspace` flag.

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

Nothing is moved or deleted. New work goes to the new root; old folders stay where they are.

- Recorded worktrees keep their recorded paths. Cleanup (`lib/work-cleanup/runtime.ts` and `cleanupOwnedWorktree` in `lib/session/session-lifecycle.ts`) still lists the old roots, so those worktrees are removed when their work ends. A later removal-only PR drops the old roots once they are empty.
- The old Neo read mirror is a cache. The new path is cloned on first use. The human may delete the old mirror by hand.
- Neo's existing session keeps its recorded folder. Changing a live session's folder would lose its SDK transcript, which is keyed by folder. Readers take Neo's folder from Neo's session row (`workspace_path`), which already records it, instead of the `neoFolderPath()` constant. The constant only names the folder for a new Neo session.
- Legacy evidence stays readable where it is.

## Change plan

1. **Neo's folder from its record** (refactor, no behaviour change). `inNeoProject` (`lib/operations/database-catalog.ts`), the find root (`lib/drivers/hyperneo-adapter.ts` via `drivers.ts`), `lib/neo/operations.ts`, `lib/neo/packs/coding/project-mirror.ts`, the Neo home root and the nightly report folder (`lib/rpc-handlers/index.ts`, `lib/neo/packs/coding/home/github.ts`) read the Neo root session's folder. `lib/neo/front-session.ts` already does. Estimate: 8 files, 40 lines, 60 test lines.
2. **Worker paths to the visible root.** Add `workerRoot()`. Swap the base in `work-locations.ts`, `exclusive-worker-workspace.ts`, `worktree-path-utils.ts`, `read-checkout-path.ts`, the Claude Desktop destination and the Copilot worktree folder. Add the new roots to cleanup next to the old ones. Update about 19 test files that assert these paths, the `worker-sandbox` verify proof, and add a verify journey showing a worker's screenshot in `Workers/` previews. Estimate: 12 files, 45 lines, 120 test lines.
3. **New Neo folder.** `neoFolderPath()` returns `Workers/Neo`. Estimate: 1 file, 2 lines, 10 test lines.
4. **Delete old cleanup roots**, after the human confirms they are empty. Removal only. Estimate: 2 files, 6 lines, 20 test lines.
