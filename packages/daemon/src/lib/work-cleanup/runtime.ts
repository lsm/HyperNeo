import { releaseWorkerOutputs, withOutputObservation, type OutputObservation } from './outputs.ts';
import { jobEnqueueWrites } from '../../storage/repositories/job-enqueue-writes.ts';
import { writeAtomic } from '../drivers/claude-native-writes.ts';
import { Logger, emitStructuredLogEvent } from '../logger.ts';
import type { JobHandlerContext } from '../../storage/job-queue-processor.ts';
import { fingerprintDeliveryClaim } from '../agent/message-delivery-metrics.ts';
import {
  mkdir,
  readFile,
  access,
  lstat,
  open,
  readdir,
  rename,
  rm,
  statfs,
} from 'node:fs/promises';
import {
  exclusiveWorkerRoot,
  isExclusiveWorkerPath,
} from '../drivers/exclusive-worker-workspace.ts';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  workCleanupReads,
  workCleanupWrites,
} from '../../storage/repositories/work-cleanup-worker.ts';
import {
  neoTodoSessionReads,
  neoTodoSessionWrites,
} from '../../storage/repositories/neo-todo-session-repository.ts';
import { workStartedSessionReads } from '../../storage/repositories/work-started-sessions-worker.ts';
import { getDataDir, workerRoot } from '../data-dir.ts';
import {
  folderInUse,
  narrowIdleWorker,
  workerExclusions,
  prunePublishedWorkerHistory,
  worktreeKeptUnsaved,
  WORKTREE_OUTSIDE_ROOT,
} from '../drivers/work-placement.ts';
import { workerWorkKey } from '../work-locations.ts';
import { codexWorkerHome } from '../drivers/worker-directories.ts';
import { verifiedClaudeCodeDirectory } from '../drivers/claude-code-adapter.ts';
import { outsideCleanupScope, scopedCleanupPath } from './path-scope.ts';
import { WorkSummarySchema, type WorkRef } from '../drivers/types.ts';
import { NEO_TODO_RELEASE_PRINCIPAL } from '../neo/session-archive-operation.ts';
import { isNeoConversationSession } from '../neo/publication-read-operation.ts';
import { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import { isLocalUser } from '../operations/caller.ts';
import { invokeOperation } from '../operations/invoke.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import type { FamilyOperationContext } from '../rpc-handlers/family-operations/context.ts';
import { WORK_CLEANUP_QUEUE } from './disk-guard.ts';
import { planWorkRelease, type WorkFolderFacts, type WorkOwner } from './plan.ts';
import {
  insideFolder,
  listWorkCleanupFolders,
  sweepWorkCleanup,
  type WorkCleanupDependencies,
} from './sweep.ts';
import { protectWorktree, withWorktreeProtection } from './protection.ts';
import { lookupWorktreeBaseDir } from '../worktree-path-utils.ts';
import { releaseWorkCleanup } from './release.ts';

const log = new Logger('work.cleanup.sweep');
type Claim = Partial<JobHandlerContext> & { id: string; report: boolean };
type Digest = Awaited<ReturnType<typeof sweepWorkCleanup>>;
const outputSchema = z.object({ directory: z.string(), files: z.number(), bytes: z.number() });
const digestSchema = z.object({
  removed: z.array(
    z.object({
      directory: z.string(),
      reason: z.string(),
      recoveryDirectory: z.string().optional(),
    })
  ),
  kept: z.record(z.string(), z.array(z.string())),
  outputs: z.record(z.string(), z.array(outputSchema)).optional(),
});
const progressSchema = z.object({
  digest: digestSchema,
  outputs: z.array(outputSchema.extend({ reason: z.string() })),
  completed: z.array(z.string()),
  deferred: z.array(z.string()).optional(),
  releaseInProgress: z.string().optional(),
  outputsDone: z.boolean(),
  report: z.boolean(),
  unreadable: z.array(z.string()),
  live: z.array(z.string()),
  todos: z.array(z.tuple([z.string(), z.array(z.string())])),
});
type Progress = z.infer<typeof progressSchema>;

async function readSweepProgress(file: string): Promise<Progress | undefined> {
  const serialized = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (serialized === undefined) return;
  let decoded: unknown;
  try {
    decoded = JSON.parse(serialized);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const progress = progressSchema.safeParse(decoded);
  if (progress.success) return progress.data;
  const retained = `${file}.invalid-${crypto.randomUUID()}`;
  await rename(file, retained);
  log.warn('Kept an unreadable sweep checkpoint and restarted inventory', { retained });
}

const DAY = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const caller = { source: 'internal', role: 'neo', principal: NEO_TODO_RELEASE_PRINCIPAL } as const;
const canonical = (path: string) =>
  scopedCleanupPath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return path;
    throw error;
  });
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  );
const readDisk = (data: string) => statfs(data);
const presence = (path: string) =>
  (process.platform === 'darwin' ? canonical(path).then(() => lstat(path)) : lstat(path)).then(
    () => 'present' as const,
    (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? 'absent' : 'unreadable')
  );
const isLive = ({ owner }: { owner: WorkOwner }) =>
  owner.kind === 'todo' ? owner.boundToLiveTodo : owner.kind === 'session' && !owner.archived;

async function children(
  root: string,
  errors: Set<string>,
  outside: Set<string>
): Promise<string[]> {
  try {
    const directory = process.platform === 'darwin' ? await scopedCleanupPath(root) : root;
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name));
  } catch (error) {
    if (outsideCleanupScope(error)) outside.add(root);
    else if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.add(root);
    return [];
  }
}

export function createWorkCleanupRuntime(context: FamilyOperationContext) {
  const { db, jobProcessor, sessionManager } = context.deps;
  const invoke = (name: string, input: Record<string, unknown>, user: OperationCaller = caller) =>
    invokeOperation(sessionManager.getOperationRegistry(), name, input, user);
  const readOwners = (refs?: WorkRef[], folder?: string, finished?: readonly WorkRef[]) =>
    db.gateway.call(workCleanupReads, 'owners', refs, folder, finished);
  const readFinished = async () =>
    (
      await Promise.all(context.neoPacks().map((pack) => pack.finishedWorktreeOwners?.() ?? []))
    ).flat();
  type Owners = Awaited<ReturnType<typeof readOwners>>;
  const resolveOwners = async (
    owners: (Owners[number] & { recordedFolder?: string | null })[],
    statuses: Map<string, ReturnType<typeof invoke>>,
    signal?: AbortSignal
  ) => {
    const rows: (Owners[number] & { readable: boolean; archived?: boolean; retry?: boolean })[] =
      [];
    for (let offset = 0; offset < owners.length; offset += 4) {
      signal?.throwIfAborted();
      rows.push(
        ...(await Promise.all(
          owners.slice(offset, offset + 4).map(async (row) => {
            const desktopWorker =
              row.owner.kind === 'finished_worker' &&
              (row.ref.adapter === 'codex-desktop' || row.ref.adapter === 'claude-desktop');
            if (row.path && !desktopWorker && row.ref.adapter !== 'claude-code')
              return { ...row, readable: true };
            const key = JSON.stringify([row.ref.adapter, row.ref.id]);
            if (!statuses.has(key)) statuses.set(key, invoke('work.status', { ref: row.ref }));
            const result = await statuses.get(key)!;
            const parsed =
              result.kind === 'completed'
                ? z
                    .object({ ok: z.literal(true), value: WorkSummarySchema })
                    .safeParse(result.value)
                : null;
            const value = parsed?.success ? parsed.data.value : null;
            const archived =
              value?.archived === true &&
              value.ref.id === row.ref.id &&
              value.ref.adapter === row.ref.adapter &&
              !value.ref.daemon;
            const directory =
              value?.execution?.directory ??
              (row.ref.adapter === 'claude-code' && row.recordedFolder
                ? await verifiedClaudeCodeDirectory(
                    row.ref.id,
                    row.recordedFolder,
                    scopedCleanupPath
                  )
                : null);
            return {
              ...row,
              path: directory ?? row.path,
              repo: row.repo ?? value?.place.folder ?? null,
              readable: directory !== null || (row.ref.adapter === 'claude-code' && !!row.path),
              archived,
              retry:
                row.ref.adapter === 'claude-desktop' &&
                archived &&
                (value.status === 'stopped' || value.status === 'done'),
            };
          })
        ))
      );
    }
    return rows;
  };
  const runSweep = async (claim: Claim, data: string) => {
    const { signal } = claim;
    const before = await readDisk(data);
    const file = join(data, 'work', 'sweep-progress.json');
    let warned = false;
    const warnOnce = (error: unknown) => {
      if (!warned) log.warn('Could not save sweep progress', { claim: claim.id, error });
      warned = true;
    };
    await mkdir(dirname(file), { recursive: true }).catch(warnOnce);
    const saved = await readSweepProgress(file);
    claim.report ||= saved?.report ?? false;
    const digest: Digest = saved?.digest ?? { removed: [], kept: {} };
    if (saved?.releaseInProgress)
      (digest.kept.interrupted_release ??= []).push(saved.releaseInProgress);
    let releaseInProgress: string | undefined;
    const completed = new Set(saved?.completed);
    const deferred = new Set(saved?.deferred);
    let outputsDone = saved?.outputsDone ?? false;
    const errors = new Set<string>();
    const outside = new Set<string>();
    const outputResults = new Map(saved?.outputs.map((row) => [row.directory, row]));
    const started = Date.now();
    const stage = (phase: string, lastFolder?: string) => {
      claim.reportStage?.(phase);
      log.info({ phase, claim: claim.id, lastFolder, elapsedMs: Date.now() - started });
    };
    const timed = async <T>(operation: string, path: string, run: () => Promise<T>) => {
      const start = Date.now();
      const record = (phase: string) =>
        emitStructuredLogEvent({
          level: 'info',
          source: 'logger',
          module: 'hyperneo:daemon:work.cleanup.sweep',
          args: ['work.cleanup.output'],
          metadata: {
            claim: claim.id,
            root: basename(path),
            operation,
            phase,
            elapsedMs: Date.now() - start,
          },
        });
      record('enter');
      try {
        return await run();
      } finally {
        record('exit');
      }
    };
    const checkpoint = async (phase: string, lastFolder?: string, required = false) => {
      const progress: Progress = {
        digest,
        outputs: [...outputResults.values()],
        completed: [...completed],
        deferred: [...deferred],
        releaseInProgress,
        outputsDone,
        report: claim.report,
        unreadable: [...unreadable],
        live: [...codexLive],
        todos: [...todos],
      };
      await timed('checkpoint', lastFolder ?? file, async () => {
        await writeAtomic(file, progress);
        if (!required) return;
        const paths = process.platform === 'win32' ? [file] : [file, dirname(file)];
        for (const path of paths) {
          const handle = await open(path, path === file ? 'r+' : 'r');
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
      }).catch((error: unknown) => {
        warnOnce(error);
        if (required) throw error;
      });
      stage(phase, lastFolder);
    };
    const recordOutput = (result: OutputObservation) => {
      const previous = outputResults.get(result.directory);
      if (
        !previous &&
        !result.files &&
        !['outside_cleanup_scope', 'session_permission_denied', 'session_timeout'].includes(
          result.reason
        )
      )
        return;
      const files = (previous?.files ?? 0) + result.files;
      let reason = result.reason;
      if (
        previous &&
        !result.files &&
        ((previous.files && ['missing', 'no_receipt', 'no_disposable_files'].includes(reason)) ||
          (previous.reason === 'removed' && reason === 'error'))
      )
        reason = previous.reason;
      else if (
        files &&
        reason !== 'removed' &&
        reason !== 'retained_contents' &&
        !reason.startsWith('partially_removed_')
      )
        reason = `partially_removed_${reason}`;
      outputResults.set(result.directory, {
        ...result,
        files,
        bytes: (previous?.bytes ?? 0) + result.bytes,
        reason,
      });
    };
    const list = (root: string) => children(root, errors, outside);
    const selected = new Map<
      string,
      { ref: WorkRef; owner: WorkOwner; archived?: boolean; retry?: boolean }
    >();
    const todos = new Map(saved?.todos);
    const statuses = new Map<string, ReturnType<typeof invoke>>();
    let initial: Awaited<ReturnType<typeof resolveOwners>> = [];
    let finished: WorkRef[] = [];
    const read = new Set<string>();
    const evidenceRoot = join(data, 'work', 'evidence');
    const worktrees = new Map<string, string[]>();
    const insideEvidence = async (folder: string) => {
      const parent = await scopedCleanupPath(dirname(folder));
      if (
        parent !== join(await scopedCleanupPath(data), 'work', 'evidence') ||
        (await lstat(folder)).isSymbolicLink()
      )
        throw new Error(`${folder} resolves outside the evidence folder; kept.`);
    };
    const checked = new Set<string>();
    let cited: Set<string> | null = new Set<string>();
    const evidenceOwner = async (folder: string): Promise<WorkFolderFacts> => {
      const name = basename(folder);
      if (!cited) throw new Error('Reference read failed');
      const facts = await db.gateway.call(workCleanupReads, 'evidence', name);
      const referenced = checked.has(folder)
        ? (await db.gateway.call(workCleanupReads, 'referenced', [folder])).length > 0
        : cited.has(folder);
      checked.add(folder);
      const settled = { inUse: false, unsaved: false } as const;
      if (!/^hn-[0-9a-f]{12}$/.test(name))
        return facts.todo
          ? {
              ...settled,
              owner: { kind: 'todo', state: facts.todo.state, boundToLiveTodo: false },
              evidence: { since: facts.todo.since, referenced },
            }
          : { ...settled, owner: null };
      const paths = worktrees.get(name);
      if (!paths) return { ...settled, owner: null };
      const states = await Promise.all(paths.map(presence));
      if (states.includes('present')) {
        await db.gateway.call(workCleanupWrites, 'forgetGone', [name]);
        return { ...settled, owner: { kind: 'worktree', present: true } };
      }
      if (states.includes('unreadable')) return { ...settled, owner: 'unreadable' };
      if (facts.goneAt === null)
        await db.gateway.call(workCleanupWrites, 'markGone', name, Date.now());
      return {
        ...settled,
        owner: { kind: 'worktree', present: false },
        evidence: { since: facts.goneAt, referenced },
      };
    };
    const readEvidence = async (folder: string): Promise<WorkFolderFacts> => {
      await insideEvidence(folder);
      const facts = await evidenceOwner(folder);
      if ('keep' in planWorkRelease(facts, Date.now())) return facts;
      return { ...facts, inUse: await folderInUse(folder).catch(() => 'unreadable' as const) };
    };
    const codexLive = new Set(saved?.live);
    const unreadable = new Set(saved?.unreadable);
    const outsideScope = {
      owner: 'unreadable',
      inUse: false,
      unsaved: false,
      veto: 'outside_cleanup_scope',
    } as const;
    const insideScope = async (folder: string) => {
      if (process.platform !== 'darwin') return true;
      return canonical(folder).then(
        () => true,
        (error: unknown) => {
          if (!outsideCleanupScope(error)) throw error;
          outside.add(folder);
          return false;
        }
      );
    };
    const readFolder = async (folder: string): Promise<WorkFolderFacts> => {
      if (outside.has(folder) || !(await insideScope(folder))) return outsideScope;
      if (errors.has(folder)) throw new Error('Folder listing failed');
      if (insideFolder(evidenceRoot, folder)) return readEvidence(folder);
      const matched = initial.filter((row) => row.path === folder);
      const fresh = read.has(folder);
      const retry = matched.find((row) => row.retry);
      const explain =
        retry ||
        matched.some(
          ({ ref, owner }) =>
            ref.adapter === 'codex-desktop' &&
            (owner.kind === 'finished_worker' ||
              (owner.kind === 'todo' && (owner.state === 'done' || owner.state === 'removed')))
        );
      const bound = fresh ? await db.gateway.call(workCleanupReads, 'liveBindings') : [];
      const unknownOwner = (veto: WorkFolderFacts['veto']): WorkFolderFacts => ({
        owner: 'unreadable',
        veto: explain ? veto : undefined,
        inUse: false,
        unsaved: false,
      });
      for (const start of bound) {
        if (start.ref) continue;
        const scope =
          start.folder && isAbsolute(start.folder)
            ? await scopedCleanupPath(start.folder).catch(() => null)
            : null;
        const path = await scopedCleanupPath(folder).catch(() => null);
        if (scope && path && !insideFolder(path, scope) && !insideFolder(scope, path)) continue;
        const reason = scope && path ? 'overlap' : 'unavailable';
        return { ...unknownOwner(undefined), veto: `unresolved_start:${reason}:${start.todoId}` };
      }
      let owners = matched;
      if (fresh) {
        const candidates = await resolveOwners(
          [
            ...(await readOwners(
              matched.map(({ ref }) => ref),
              folder,
              matched.some(({ owner }) => owner.kind === 'finished_worker')
                ? await readFinished()
                : finished
            )),
            ...bound.flatMap(({ ref, todoId, state, folder: start }) =>
              ref
                ? [
                    {
                      ref,
                      todoId,
                      path: null,
                      recordedFolder: start,
                      repo: null,
                      owner: { kind: 'todo' as const, state, boundToLiveTodo: true },
                    },
                  ]
                : []
            ),
          ],
          new Map(),
          signal
        );
        owners = [];
        let canonicalFolder: string | undefined;
        for (const row of candidates) {
          if (row.path === folder || !row.readable) owners.push(row);
          else if (row.path !== null && isLive(row)) {
            canonicalFolder ??= await canonical(folder);
            if (insideFolder(canonicalFolder, await canonical(row.path))) owners.push(row);
          }
        }
      }
      read.add(folder);
      const same = (row: (typeof owners)[number]) =>
        row.retry && row.ref.id === retry?.ref.id && row.path === folder;
      const row = owners.find(isLive) ?? (retry ? owners.find(same) : owners[0]);
      if (retry && !row) return unknownOwner('archive_changed');
      if (!row) return { owner: null, inUse: false, unsaved: false };
      selected.set(folder, row);
      todos.set(
        folder,
        owners.flatMap(({ todoId }) => (todoId ? [todoId] : []))
      );
      if (!row.readable) return unknownOwner(`unreadable_${row.ref.adapter}`);
      const facts: WorkFolderFacts = { owner: row.owner, inUse: false, unsaved: false };
      if (explain && isLive(row)) {
        facts.veto = `live_${row.owner.kind}_${row.ref.adapter}`;
        if (!retry) codexLive.add(folder);
      }
      if ('keep' in planWorkRelease(facts, Date.now())) {
        if (
          row.owner.kind === 'session' &&
          !row.owner.archived &&
          row.repo &&
          owners.length === 1
        ) {
          const { ref, repo } = row;
          const idleBranch = () => {
            const session = sessionManager.getSessionFromDB(ref.id);
            if (
              !session ||
              session.status !== 'active' ||
              session.config.toolProfile !== 'worker' ||
              session.config.harness ||
              session.worktree?.worktreePath !== folder ||
              session.worktree.mainRepoPath !== repo ||
              sessionManager.getCachedSession(ref.id) ||
              sessionManager.isRuntimeSettingsPreparing(ref.id)
            )
              return;
            const state = JSON.parse(session.processingState ?? 'null');
            if (state?.status === 'idle' && !state.pendingQuestion) return session.worktree.branch;
          };
          const branch = idleBranch();
          if (!branch?.startsWith('session/')) return facts;
          const paths = await workerExclusions(repo).catch(() => []);
          if (!paths.length) return facts;
          const claim = await db.gateway.call(
            workStartedSessionReads,
            'exclusiveWorkspace',
            ref.id
          );
          const root = claim ? exclusiveWorkerRoot() : await lookupWorktreeBaseDir(repo);
          if (folder === join(root, ref.id) && !(await protectWorktree(db, ref)(folder, repo)))
            await narrowIdleWorker(folder, repo, branch, claim, paths, (update) =>
              sessionManager
                .getSessionLifecycle()
                .updateIdleWorkspace(ref.id, () => idleBranch() === branch, update)
            );
        }
        return facts;
      }
      if (!fresh || !(await exists(folder))) return facts;
      if (row.ref.adapter === 'hyperneo' && (await isExclusiveWorkerPath(folder))) {
        const claim = await db.gateway.call(
          workStartedSessionReads,
          'exclusiveWorkspace',
          row.ref.id
        );
        if (claim?.folder === (await canonical(folder))) return facts;
      }
      return { ...facts, inUse: await folderInUse(folder).catch(() => 'unreadable' as const) };
    };
    const deps: WorkCleanupDependencies = {
      signal,
      digest,
      beforeRelease: async (folder) => {
        releaseInProgress = folder;
        await checkpoint('release', folder, true);
      },
      checkpoint: (folder) => {
        releaseInProgress = undefined;
        return checkpoint('folders', folder);
      },
      list: async () => {
        signal?.throwIfAborted();
        for (const kind of outputsDone ? [] : ['builds', 'scratch']) {
          const root = join(workerRoot(), 'work', kind);
          const entries = await timed('inventory', root, async () => {
            const directory = process.platform === 'darwin' ? await scopedCleanupPath(root) : root;
            return readdir(directory, { withFileTypes: true });
          }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT')
              outputResults.set(root, {
                directory: root,
                files: 0,
                bytes: 0,
                reason: outsideCleanupScope(error) ? 'outside_cleanup_scope' : 'scan_error',
              });
            return [];
          });
          for (const entry of entries) {
            const directory = join(root, entry.name);
            if (outputResults.has(directory)) continue;
            outputResults.set(directory, { directory, files: 0, bytes: 0, reason: 'not_eligible' });
          }
        }
        stage('owners');
        finished = await readFinished();
        const owned = await resolveOwners(
          await readOwners(undefined, undefined, finished),
          statuses,
          signal
        );
        stage('inventory');
        initial = owned;
        const repos = [...new Set(owned.flatMap((row) => (row.repo ? [row.repo] : [])))];
        const shared = [
          join(codexWorkerHome(), 'worktrees'),
          ...repos.map((repo) => join(repo, '.claude', 'worktrees')),
        ];
        for (const { ref, owner, path } of owned) {
          if (
            ref.adapter !== 'codex-desktop' ||
            (path && insideFolder(shared[0], path)) ||
            (owner.kind !== 'finished_worker' &&
              (owner.kind !== 'todo' || (owner.state !== 'done' && owner.state !== 'removed')))
          )
            continue;
          const checkout = await db.gateway.call(workStartedSessionReads, 'workerCheckout', ref);
          if (
            checkout &&
            isAbsolute(checkout) &&
            !insideFolder(shared[0], checkout) &&
            (await insideScope(checkout)) &&
            (await exists(checkout))
          ) {
            const kept = (digest.kept[WORKTREE_OUTSIDE_ROOT] ??= []);
            if (!kept.includes(checkout)) kept.push(checkout);
          }
        }
        const workers = workerRoot();
        const projects = await list(join(workers, 'projects'));
        const claude = await list(join(workers, 'claude-worktrees'));
        const codex = await list(shared[0]);
        const copilot = await list(join(workers, 'copilot-worktrees'));
        const exclusive = [exclusiveWorkerRoot()];
        const roots = [
          join(workers, 'worktrees'),
          ...exclusive,
          ...projects.map((project) => join(project, 'worktrees')),
          ...claude,
          ...codex,
          ...copilot,
          ...shared.slice(1),
        ];
        const folders = [
          ...(await Promise.all(roots.map(list)))
            .flat()
            .filter((folder) => !exclusive.includes(folder)),
          ...(
            await Promise.all(
              owned.map(async ({ owner, path }) =>
                owner.kind === 'finished_worker' &&
                path &&
                (await insideScope(path)) &&
                (await exists(path))
                  ? [path]
                  : []
              )
            )
          ).flat(),
        ];
        for (const path of [
          ...folders,
          ...owned.flatMap((row) => (row.path ? [row.path] : [])),
          ...(await db.gateway.call(workCleanupReads, 'workerFolders')),
        ]) {
          const key = workerWorkKey(path);
          worktrees.set(key, [...(worktrees.get(key) ?? []), path]);
        }
        const evidence = await list(evidenceRoot);
        if (evidence.length)
          cited = await db.gateway.call(workCleanupReads, 'referenced', evidence).then(
            (paths) => new Set(paths),
            () => null
          );
        stage('folders');
        const candidates = new Set(
          listWorkCleanupFolders(
            folders,
            owned.flatMap((row) => (row.path ? [{ path: row.path }] : [])),
            shared
          )
        );
        const skipped = [...new Set(folders)].filter((folder) => !candidates.has(folder));
        if (skipped.length) digest.kept.shared_without_worker = skipped.map(workerWorkKey);
        else delete digest.kept.shared_without_worker;
        return [...evidence, ...candidates, ...errors, ...outside];
      },
      read: async (folder) => {
        const facts = await readFolder(folder);
        if (facts.owner === 'unreadable') unreadable.add(folder);
        else unreadable.delete(folder);
        return facts;
      },
      release: async (folder) => {
        if (insideFolder(evidenceRoot, folder)) {
          await insideEvidence(folder);
          signal?.throwIfAborted();
          await rm(folder, { recursive: true, force: true });
          if (worktrees.has(basename(folder)))
            await db.gateway.call(workCleanupWrites, 'forgetGone', [basename(folder)]);
          return true;
        }
        const worker = selected.get(folder);
        if (!worker) return { keep: 'unknown' };
        const { ref, owner, retry, archived } = worker;
        if (retry) {
          if ((await lstat(folder)).isSymbolicLink()) return { keep: 'checkout_alias' };
          if (
            !(await db.gateway.call(workCleanupWrites, 'reconcileClaudeCheckout', ref.id, folder))
          )
            return { keep: 'checkout_mismatch' };
        }
        signal?.throwIfAborted();
        const session = ref.adapter === 'hyperneo' ? sessionManager.getSessionFromDB(ref.id) : null;
        if (
          session?.status !== 'archived' &&
          owner.kind === 'finished_worker' &&
          (owner.wasArchived ||
            !(await readFinished()).some(
              (finished) => finished.adapter === ref.adapter && finished.id === ref.id
            ))
        ) {
          if (ref.adapter === 'hyperneo') return { keep: 'live' };
          const outcome = await invoke('work.status', { ref });
          const status =
            outcome.kind === 'completed'
              ? z.object({ ok: z.literal(true), value: WorkSummarySchema }).safeParse(outcome.value)
              : null;
          if (!status?.success || status.data.value.archived !== true) {
            if (ref.adapter !== 'codex-desktop') return { keep: 'live' };
            codexLive.add(folder);
            return { keep: status?.success ? 'codex_not_archived' : 'unreadable_codex-desktop' };
          }
        }
        signal?.throwIfAborted();
        if (
          session?.status === 'archived' &&
          session.metadata.worktreeCleanup?.removed === false &&
          (todos.get(folder)?.length ?? 0) === 0
        ) {
          const receipt = await withOutputObservation(db, recordOutput, () =>
            sessionManager.cleanupArchivedWorktree(ref.id)
          );
          return receipt?.removed ? true : { keep: receipt?.reason ?? 'archive_kept' };
        }
        return releaseWorkCleanup(
          folder,
          todos.get(folder) ?? [],
          async () => {
            const current =
              ref.adapter === 'hyperneo' ? sessionManager.getSessionFromDB(ref.id) : null;
            if (
              current &&
              current.status !== 'archived' &&
              (current.metadata?.archivedWorktree || current.metadata?.worktreeCleanup)
            )
              return false;
            const result = await db.gateway.call(
              neoTodoSessionWrites,
              'fenceWorkerRelease',
              ref,
              Date.now(),
              'work folder cleanup'
            );
            return result === 'not_started_by_us' ? result : result === 'fenced';
          },
          async () => {
            const completed =
              !archived &&
              session?.status !== 'archived' &&
              (await db.gateway.call(neoTodoSessionReads, 'doingTodoOn', ref, null, ['done']));
            const archiveCaller = {
              ...caller,
              ...(retry && { releaseCheckout: folder }),
              releaseRequiresCleanFolder: !!completed,
            };
            signal?.throwIfAborted();
            return withOutputObservation(db, recordOutput, () =>
              invoke('neo.session.archive', { ref }, archiveCaller)
            );
          },
          (todoId, receipt) =>
            db.gateway.call(neoTodoSessionWrites, 'recordReleased', todoId, receipt)
        );
      },
      tell: async (digest) => {
        if (!outputsDone) {
          stage('outputs');
          await releaseWorkerOutputs(db, undefined, recordOutput, {
            signal,
            completed,
            deferred,
            timed,
            checkpoint: (path) => checkpoint('outputs', path),
          });
          signal?.throwIfAborted();
          outputsDone = true;
          completed.clear();
          deferred.clear();
          await checkpoint('outputs-done');
        }
        stage('report');
        digest.outputs = {};
        for (const { reason, ...result } of outputResults.values())
          (digest.outputs[reason] ??= []).push(result);
        const projects = await db.gateway.call(workCleanupReads, 'reclaimedProjects');
        for (let offset = 0; offset < projects.length; offset += 4) {
          signal?.throwIfAborted();
          await Promise.allSettled(
            projects.slice(offset, offset + 4).map(async ({ project, historyVersion }) => {
              const pinsRemain = await prunePublishedWorkerHistory(project);
              if (!pinsRemain && historyVersion !== null)
                await db.gateway.call(
                  workCleanupWrites,
                  'forgetGone',
                  [`history:${project}`],
                  historyVersion
                );
            })
          );
        }
        const after = await statfs(data);
        const now = Date.now();
        const unsaved = Object.entries(digest.kept).flatMap(([reason, folders]) =>
          worktreeKeptUnsaved(reason) ? folders : []
        );
        const settled = new Set([
          ...codexLive,
          ...digest.removed.map(({ directory }) => directory),
          ...(digest.kept.live ?? []).filter((folder) => !unreadable.has(folder)),
        ]);
        const rows = new Map(
          (await db.gateway.call(workCleanupReads, 'gone')).map(({ key, goneAt }) => [key, goneAt])
        );
        await db.gateway.call(
          workCleanupWrites,
          'forgetGone',
          (
            await Promise.all(
              [...rows.keys()].map(async (key) => {
                const folder = key.slice(key.indexOf(':') + 1);
                return /^(unsaved|told):/.test(key) &&
                  !unsaved.includes(folder) &&
                  (settled.has(folder) || (await presence(folder)) === 'absent')
                  ? [key]
                  : [];
              })
            )
          ).flat()
        );
        for (const folder of unsaved)
          await db.gateway.call(workCleanupWrites, 'markGone', `unsaved:${folder}`, now);
        if (claim.report || digest.removed.length > 0) {
          const recoveries = digest.removed.flatMap(({ recoveryDirectory }) =>
            recoveryDirectory ? [recoveryDirectory] : []
          );
          const recovered = recoveries.length
            ? ` Relocated checkouts and recovery data: ${JSON.stringify(recoveries)}.`
            : '';
          await context.workCleanupAttention?.({
            kind: 'work.cleanup',
            subject: { type: 'work_cleanup', id: 'local' },
            since: now,
            facts: {
              text: `Work cleanup: cleared ${digest.removed.length} worker paths; volume available-space change: ${(after.bavail - before.bavail) * after.bsize} bytes. Kept by reason: ${JSON.stringify(digest.kept)}.${recovered}`,
            },
          });
        }
        for (const folder of unsaved) {
          const since = rows.get(`unsaved:${folder}`);
          if (since === undefined || now - since < 3 * DAY || rows.has(`told:${folder}`)) continue;
          const outcome = await context
            .workCleanupAttention?.({
              kind: 'work.cleanup',
              subject: { type: 'work_cleanup', id: `unsaved:${folder}` },
              since,
              facts: {
                text: `Unsaved work kept for 3 days at ${folder} (todo ${(todos.get(folder) ?? []).join(', ')}); Neo decides with the human.`,
              },
            })
            .catch(() => null);
          if (outcome && 'told' in outcome)
            await db.gateway.call(workCleanupWrites, 'markGone', `told:${folder}`, now);
        }
      },
    };
    const result = await withWorktreeProtection(db, () => sweepWorkCleanup(deps));
    await rm(file, { force: true });
    stage('complete');
    return result;
  };
  let active: { claim: Claim; result: Promise<Digest> } | undefined;
  const waiting = new Set<string>();
  const enqueueResolved = async () => {
    if (active || !waiting.size) return;
    const bound = await db.gateway.call(workCleanupReads, 'liveBindings');
    const resolved = [...waiting].filter(
      (id) => !bound.some((row) => row.todoId === id && !row.ref)
    );
    if (!resolved.length) return;
    await db.gateway.call(jobEnqueueWrites, 'enqueueOrAdvancePending', {
      queue: WORK_CLEANUP_QUEUE,
      payload: {},
      matchPayload: {},
      runAt: Date.now(),
    });
    for (const id of resolved) waiting.delete(id);
  };
  const retryResolved = () =>
    enqueueResolved().catch((error) => log.warn('Cleanup retry failed', error));
  if (context.driverCleanup) {
    const unsubscribe = context.deps.internalEventBus.subscribe('neo.changed', retryResolved, {
      subscriberName: 'work-cleanup-binding',
    });
    context.driverCleanup.push(async () => unsubscribe());
  }
  const sweep = (superpipe({})('work.cleanup.sweep') as PipelineAPI)
    .input(['user', 'claim'])
    .pipe(
      (user: OperationCaller | undefined) => {
        if (!user) return { value: true };
        const binding = user.sessionId
          ? new NeoRepository(db.getDatabase()).getBindingBySession(user.sessionId)
          : null;
        return isLocalUser(user) || isNeoConversationSession(user, binding)
          ? { value: true }
          : { reason: { accepted: false as const, reason: 'human_or_neo_only' as const } };
      },
      'user',
      'result:outcome'
    )
    .pipe(getDataDir, undefined, 'data')
    .pipe(
      async (claim: Claim, data: string) => {
        if (active?.claim.signal?.aborted) await active.result.catch(() => {});
        claim.signal?.throwIfAborted();
        if (active) {
          active.claim.report ||= claim.report;
          log.info({ phase: 'joined', claim: claim.id, active: active.claim.id });
          return active.result;
        }
        const result = runSweep(claim, data)
          .then((digest) => {
            waiting.clear();
            for (const reason of Object.keys(digest.kept))
              if (reason.startsWith('unresolved_start:'))
                waiting.add(reason.replace(/^unresolved_start:(?:(?:overlap|unavailable):)?/, ''));
            return digest;
          })
          .finally(async () => {
            active = undefined;
            await retryResolved();
          });
        active = { claim, result };
        return result;
      },
      ['claim', 'data'],
      'outcome'
    )
    .endAsync('outcome') as (
    user: OperationCaller | undefined,
    claim: Claim
  ) => Promise<Digest | { accepted: false; reason: 'human_or_neo_only' }>;
  const queue = WORK_CLEANUP_QUEUE;
  const schedule = async (startup = false) => {
    await db.gateway.call(jobEnqueueWrites, 'enqueueUniquePending', {
      queue,
      payload: {},
      matchPayload: {},
      activeStatuses: startup ? ['pending', 'processing'] : ['pending'],
      runAt: Date.now() + SWEEP_INTERVAL_MS,
    });
  };
  jobProcessor.register(queue, async (job, handler) => {
    try {
      return await sweep(undefined, {
        ...handler,
        id: job.id + '/' + fingerprintDeliveryClaim(job.claimToken),
        report: job.payload.reason === 'disk',
      });
    } finally {
      await schedule();
    }
  });
  if (process.env.NODE_ENV !== 'test') context.startupTasks?.push(schedule(true));
  return defineOperation({
    name: 'work.cleanup.sweep',
    description: 'Remove finished workers’ saved worktrees and tell Neo what was kept.',
    inputSchema: z.object({}),
    resultSchema: z.union([
      digestSchema.required({ outputs: true }),
      z.object({ accepted: z.literal(false), reason: z.literal('human_or_neo_only') }),
    ]),
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute: async (_input, user) => sweep(user, { id: crypto.randomUUID(), report: true }),
  });
}
