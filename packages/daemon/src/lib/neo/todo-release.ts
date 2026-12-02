import { existsSync, realpathSync } from 'node:fs';
import simpleGit from 'simple-git';
import superpipe, { type PipelineAPI } from 'superpipe';
import { NEO_TODO_RELEASE_PRINCIPAL } from './session-archive-operation.ts';
import {
  branchesHeldElsewhere,
  WORKTREE_IN_USE,
  WORKTREE_UNVERIFIED,
} from '../drivers/work-placement.ts';
import type { WorkAdapter, WorkRef, WorkSummary } from '../drivers/types.ts';
import { workerWorkKey, workerWorkLocations } from '../work-locations.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import type { OperationCaller } from '../operations/registry.ts';
import {
  neoWorkerKey,
  type NeoTodoSessionRepository,
} from '../../storage/repositories/neo-todo-session-repository.ts';

type FinishedWorker = ReturnType<NeoTodoSessionRepository['finishedWorkers']>[number];
type Invoke = (
  caller: OperationCaller,
  name: string,
  input: Record<string, unknown>
) => Promise<OperationOutcome>;
export type WorkerCompact = (
  adapter: string
) => Pick<WorkAdapter, 'compact' | 'cacheUntil'> | undefined;
type ReuseDecision = ReturnType<typeof followSessionReuse>;
type KeptWorker = {
  ref: WorkRef;
  decision: ReuseDecision;
  hasLookup: boolean;
  canCompact: boolean;
  keepsCold: boolean;
  lastUse: number;
  cacheUntil: number | null;
};
const DEFAULT_CACHE_MS = 60 * 60_000;

export function planKeptWorker(kept: KeptWorker, now: number): ReuseDecision {
  if ('value' in kept.decision || !kept.hasLookup) return kept.decision;
  const until = kept.cacheUntil ?? kept.lastUse + DEFAULT_CACHE_MS;
  return kept.canCompact && (kept.keepsCold || now <= until) ? kept.decision : { value: kept.ref };
}

type Released = { released: unknown };
type Kept = {
  kept:
    | 'named_by_human'
    | 'bound_to_live_todo'
    | 'remote_worker'
    | 'worker_folder_unknown'
    | 'sent_to_existing'
    | 'not_started_by_us'
    | 'kept_for_reuse';
};
type ReuseFacts = Awaited<ReturnType<NeoTodoSessionRepository['reuseFacts']>>;
type Folder = { ref: WorkRef; directory: string | null; dirty: boolean; unpushed: number };
type Pending = {
  pending: string;
  code:
    | 'dirty'
    | 'unpushed'
    | 'archive_refused'
    | 'worktree_in_use'
    | 'worktree_unverified'
    | 'error';
};

const RELEASE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const daemon: OperationCaller = {
  source: 'internal',
  role: 'neo',
  principal: NEO_TODO_RELEASE_PRINCIPAL,
};

export function planNeoTodoRelease(row: FinishedWorker): { value: WorkRef } | { reason: Kept } {
  if (row.target.verb === 'send' && !row.owned) return { reason: { kept: 'sent_to_existing' } };
  if (row.humanNamed) return { reason: { kept: 'named_by_human' } };
  if (row.shared) return { reason: { kept: 'bound_to_live_todo' } };
  if (row.ref.daemon) return { reason: { kept: 'remote_worker' } };
  if (!row.owned) return { reason: { kept: 'not_started_by_us' } };
  return { value: row.ref };
}

export function requireNeoWorkerSaved(
  folder: Folder
): { value: WorkRef } | { reason: Kept | Pending } {
  if (folder.directory === null) return { reason: { kept: 'worker_folder_unknown' } };
  if (folder.dirty)
    return { reason: { code: 'dirty', pending: `uncommitted changes in ${folder.directory}` } };
  if (folder.unpushed > 0)
    return {
      reason: {
        code: 'unpushed',
        pending: `${folder.unpushed} unpushed commits in ${folder.directory}`,
      },
    };
  return { value: folder.ref };
}

export function followSessionReuse(
  facts: ReuseFacts,
  ref: WorkRef
): { value: WorkRef } | { reason: Kept } {
  const keep = facts && facts.mode !== 'per_todo' && facts.hasFolder && facts.askOpen;
  return keep ? { reason: { kept: 'kept_for_reuse' } } : { value: ref };
}

export function planProbeSessions(
  found: { places?: { work: Pick<WorkSummary, 'ref' | 'place'>[] }[] } | null,
  worker: WorkRef,
  roots: string[]
): WorkRef[] {
  return (found?.places ?? [])
    .flatMap((group) => group.work)
    .filter(({ ref, place }) => {
      const inside = roots.some((root) => place.folder?.startsWith(`${root}/`));
      return inside && !ref.daemon && (ref.adapter !== worker.adapter || ref.id !== worker.id);
    })
    .map(({ ref }) => ref);
}

async function archiveProbeSessions(
  ref: WorkRef,
  folder: Folder,
  row: FinishedWorker,
  invoke: Invoke,
  sessions: NeoTodoSessionRepository
): Promise<{ value: WorkRef } | { reason: Pending }> {
  const directory = folder.directory ?? '';
  const outcome = await invoke(daemon, 'work.find', {
    text: workerWorkKey(directory),
    localOnly: true,
    limit: 50,
  });
  const { scratch, builds } = workerWorkLocations(directory);
  const found =
    outcome.kind === 'completed'
      ? (outcome.value as Parameters<typeof planProbeSessions>[0])
      : null;
  for (const probe of planProbeSessions(found, ref, [scratch, builds])) {
    await sessions.write('recordProbe', probe, row.todoId);
    const archived = readNeoTodoArchive(
      await invoke(daemon, 'neo.session.archive', { ref: probe })
    );
    if ('reason' in archived) return archived;
  }
  return { value: ref };
}

async function readWorkerFolder(ref: WorkRef, invoke: Invoke): Promise<Folder> {
  const outcome = await invoke(daemon, 'work.status', { ref });
  const status =
    outcome.kind === 'completed'
      ? (outcome.value as { value?: { execution?: { directory?: string } } } | null)
      : null;
  const directory = status?.value?.execution?.directory ?? null;
  const clean = { ref, directory, dirty: false, unpushed: 0 };
  if (!directory) return clean;
  if (!existsSync(directory)) return { ...clean, directory: null };
  const git = simpleGit(directory);
  if (!(await git.checkIsRepo())) return clean;
  const own = realpathSync((await git.revparse(['--show-toplevel'])).trim());
  const held = branchesHeldElsewhere(await git.raw(['worktree', 'list', '--porcelain']), own);
  const [state, unpushed] = await Promise.all([
    git.status(['--ignore-submodules=none']),
    git.raw(['rev-list', '--count', 'HEAD', '--not', '--remotes', '--tags', ...held]),
  ]);
  return { ...clean, dirty: !state.isClean(), unpushed: Number(unpushed.trim()) };
}

export function readNeoTodoArchive(
  outcome: OperationOutcome
): { value: Released } | { reason: Pending } {
  const result =
    outcome.kind === 'completed'
      ? (outcome.value as {
          ok?: boolean;
          reason?: string;
          value?: { worktree?: { reason?: string } };
        })
      : null;
  if (result?.reason === 'not_started_by_us')
    return { value: { released: { kept: 'not_started_by_us' } } };
  const kept = result?.value?.worktree?.reason;
  return result?.ok && kept !== WORKTREE_IN_USE && !kept?.startsWith(WORKTREE_UNVERIFIED)
    ? { value: { released: result } }
    : {
        reason: {
          code:
            kept === WORKTREE_IN_USE
              ? 'worktree_in_use'
              : kept?.startsWith(WORKTREE_UNVERIFIED)
                ? 'worktree_unverified'
                : 'archive_refused',
          pending: JSON.stringify(result ?? outcome).slice(0, 300),
        },
      };
}

const releaseWorker = (superpipe({})('neo.todo.release-worker') as PipelineAPI)
  .input(['row', 'invoke', 'sessions', 'workerCompact', 'now'])
  .pipe(
    async (row: FinishedWorker, sessions: NeoTodoSessionRepository) => {
      if (!row.releasedBy) return { value: row };
      const released = { released: { sameWorkerAs: row.releasedBy } };
      await sessions.write('recordReleased', row.todoId, released.released);
      return { reason: released };
    },
    ['row', 'sessions'],
    'result:release'
  )
  .pipe(planNeoTodoRelease, 'release', 'result:release')
  .pipe(readWorkerFolder, ['release', 'invoke'], 'folder')
  .pipe(requireNeoWorkerSaved, 'folder', 'result:release')
  .pipe(
    async (
      ref: WorkRef,
      row: FinishedWorker,
      sessions: NeoTodoSessionRepository,
      lookup: WorkerCompact | undefined
    ): Promise<KeptWorker> => {
      const reuse = await sessions.read('reuseFacts', row.todoId);
      const decision = followSessionReuse(reuse, ref);
      const adapter = 'reason' in decision ? lookup?.(ref.adapter) : undefined;
      const canCompact = !!adapter?.compact;
      const cacheUntil = canCompact ? ((await adapter.cacheUntil?.(ref)) ?? null) : null;
      return {
        ref,
        decision,
        hasLookup: !!lookup,
        canCompact,
        keepsCold: reuse?.mode === 'per_ask',
        lastUse: row.lastUse,
        cacheUntil,
      };
    },
    ['release', 'row', 'sessions', 'workerCompact'],
    'kept'
  )
  .pipe(planKeptWorker, ['kept', 'now'], 'result:release')
  .pipe(
    async (ref: WorkRef, sessions: NeoTodoSessionRepository) => {
      const fence = await sessions.write('fenceWorkerRelease', ref, Date.now());
      if (fence === 'not_started_by_us') {
        const kept: Kept = { kept: 'not_started_by_us' };
        return { reason: kept };
      }
      return fence === 'fenced'
        ? { value: ref }
        : { reason: { kept: 'bound_to_live_todo' as const } };
    },
    ['release', 'sessions'],
    'result:release'
  )
  .pipe(archiveProbeSessions, ['release', 'folder', 'row', 'invoke', 'sessions'], 'result:release')
  .pipe(
    async (ref: WorkRef, invoke: Invoke) =>
      readNeoTodoArchive(await invoke(daemon, 'neo.session.archive', { ref })),
    ['release', 'invoke'],
    'result:release'
  )
  .pipe(
    async (released: Released, row: FinishedWorker, sessions: NeoTodoSessionRepository) => {
      await sessions.write('recordReleased', row.todoId, released.released);
      return { value: released };
    },
    ['release', 'row', 'sessions'],
    'result:release'
  )
  .endAsync('release') as (
  row: FinishedWorker,
  invoke: Invoke,
  sessions: NeoTodoSessionRepository,
  workerCompact: WorkerCompact | undefined,
  now: number
) => Promise<Released | Kept | Pending>;

export async function releaseNeoTodoWorkers(
  sessions: NeoTodoSessionRepository,
  invoke: Invoke,
  warn: (message: string, error: unknown) => void,
  now = Date.now(),
  wake?: (row: FinishedWorker, reason: string) => Promise<void>,
  workerCompact?: WorkerCompact
): Promise<void> {
  const rows = await sessions.read('finishedWorkers', now - RELEASE_WINDOW_MS);
  const notified = new Set(
    rows.filter((row) => row.pending?.notified).map((row) => neoWorkerKey(row.ref))
  );
  for (const row of rows) {
    try {
      const outcome = await releaseWorker(row, invoke, sessions, workerCompact, now).catch(
        (error: unknown): Pending => ({
          code: 'error',
          pending: error instanceof Error ? error.message : String(error),
        })
      );
      if ('kept' in outcome && outcome.kept === 'kept_for_reuse') {
        await sessions.write('recordReleaseKept', row.todoId, outcome);
      } else if ('kept' in outcome && outcome.kept !== 'bound_to_live_todo') {
        await sessions.write('recordReleased', row.todoId, outcome);
      } else if ('pending' in outcome) {
        const pending = {
          code: outcome.code,
          reason: outcome.pending,
          since: row.pending?.since ?? now,
          notified: row.pending?.notified ?? false,
        };
        if (row.pending?.code !== pending.code)
          warn(`Finished todo ${row.todoId} worker archive pending`, pending.reason);
        await sessions.write('recordReleasePending', row.todoId, pending);
        if (
          wake &&
          !notified.has(neoWorkerKey(row.ref)) &&
          now - pending.since >= 24 * 60 * 60 * 1000
        ) {
          try {
            await wake(row, pending.reason);
            notified.add(neoWorkerKey(row.ref));
            await sessions.write('recordReleasePending', row.todoId, {
              ...pending,
              notified: true,
            });
          } catch (error) {
            warn(`Finished todo ${row.todoId} worker notification pending`, error);
          }
        }
      }
    } catch (error) {
      warn(`Finished todo ${row.todoId} worker release failed`, error);
    }
  }
}
