import { existsSync } from 'node:fs';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  archiveInputRefusal,
  checksArchiveInput,
  NEO_TODO_RELEASE_PRINCIPAL,
} from './session-archive-operation.ts';
import { NEO_CLEAN_FOLDER_STEPS } from './todo-completion.ts';
import {
  WORKER_FOLDER_DIRTY,
  WORKTREE_IN_USE,
  WORKTREE_REFERENCED,
  WORKTREE_UNVERIFIED,
  WORKTREE_MARKED,
  worktreeKeptUnsaved,
} from '../drivers/work-placement.ts';
import { REMOTE_CONTROL_ON } from '../drivers/types.ts';
import type { Result, WorkAdapter, WorkDetail, WorkRef, WorkSummary } from '../drivers/types.ts';
import { workerWorkKey, workerWorkLocations } from '../work-locations.ts';
import type { OperationFailure, OperationOutcome } from '../operations/invoke.ts';
import { errorMessage } from '../utils/error-message.ts';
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
type Wake = (row: FinishedWorker, reason: string) => Promise<void>;
type AskWorker = (row: FinishedWorker, message: string) => Promise<void>;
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
    | 'sent_to_existing'
    | 'not_started_by_us'
    | 'kept_for_reuse'
    | 'human_input'
    | 'reopened';
};
type ReuseFacts = Awaited<ReturnType<NeoTodoSessionRepository['reuseFacts']>>;
type Pending = {
  pending: string;
  archivedInApp?: true;
  code:
    | typeof WORKER_FOLDER_DIRTY
    | typeof REMOTE_CONTROL_ON
    | 'archive_refused'
    | 'archive_not_delivered'
    | 'input_unverified'
    | 'worktree_in_use'
    | 'worktree_unverified'
    | 'error';
  searchedAt?: number;
};
type Searched = { ref: WorkRef; searchedAt?: number };
type Waiting = { waiting: number };

const RELEASE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RETRY_WAIT_MS = 10 * 60_000;
const REMOTE_CONTROL_RETRY_MS = 6 * 60 * 60 * 1000;
const PENDING_NOTICE_MS = 24 * 60 * 60 * 1000;
const PROBE_SEARCH_EVERY_MS = 6 * 60 * 60 * 1000;
const daemon: OperationCaller = {
  source: 'internal',
  role: 'neo',
  principal: NEO_TODO_RELEASE_PRINCIPAL,
};

export function planNeoTodoRelease(row: FinishedWorker): { value: WorkRef } | { reason: Kept } {
  if (row.target.verb === 'send' && !row.ref.daemon && !row.owned)
    return { reason: { kept: 'sent_to_existing' } };
  if (row.humanNamed) return { reason: { kept: 'named_by_human' } };
  if (row.shared) return { reason: { kept: 'bound_to_live_todo' } };
  if (!row.ref.daemon && !row.owned) return { reason: { kept: 'not_started_by_us' } };
  return { value: row.ref };
}

export function planReleaseRetry(
  ref: WorkRef,
  row: FinishedWorker,
  now: number
): { value: WorkRef } | { reason: Waiting } {
  if (row.pending?.at === undefined) return { value: ref };
  const { code, since, at } = row.pending;
  if (code === REMOTE_CONTROL_ON && now < at + REMOTE_CONTROL_RETRY_MS)
    return { reason: { waiting: at + REMOTE_CONTROL_RETRY_MS } };
  const failingFor = code === 'archive_not_delivered' ? MAX_RETRY_WAIT_MS : at - since;
  const retryAt = at + Math.min(failingFor, MAX_RETRY_WAIT_MS);
  return now < retryAt ? { reason: { waiting: retryAt } } : { value: ref };
}

export function planPendingNotice(
  pending: { code: string; since: number; at: number },
  told: { notified: boolean; leftoversTold: boolean }
): 'leftovers' | 'delay' | null {
  if (pending.code === WORKER_FOLDER_DIRTY) return told.leftoversTold ? null : 'leftovers';
  return !told.notified && pending.at - pending.since >= PENDING_NOTICE_MS ? 'delay' : null;
}

const pendingNoticeText = (notice: 'leftovers' | 'delay', outcome: Pending) =>
  notice === 'delay'
    ? `has been pending release for 24 hours: ${outcome.pending}`
    : `cannot be archived yet (${outcome.pending}). ${
        outcome.archivedInApp
          ? 'Its session is already archived in its own app, so nobody was asked to clean the folder: decide with the human whether to save or delete the files'
          : 'The daemon asks the worker to clean the folder and archives it once it is clean; step in only if the worker cannot settle the files'
      }`;

const cleanFolderRequest = (pending: string) =>
  `Your work is finished, but your session cannot be archived yet (${pending}).\n${NEO_CLEAN_FOLDER_STEPS} The daemon archives the session by itself once nothing is uncommitted, untracked or ignored; do not report that it is clean.`;

const keptWorktree = (released: unknown) =>
  (released as { value?: { worktree?: { directory?: string; reason?: string } } })?.value?.worktree;

export function unsavedWorkReport(released: unknown): string | null {
  const worktree = keptWorktree(released);
  return worktree?.directory && worktree.reason && worktreeKeptUnsaved(worktree.reason)
    ? `was archived with unsaved work kept at ${worktree.directory}: ${worktree.reason} Neo decides with the human whether to save or discard it`
    : null;
}

export function unsavedWorkAlreadyTold(released: unknown, others: readonly unknown[]): boolean {
  const worktree = keptWorktree(released);
  return (
    worktree?.reason === WORKTREE_MARKED &&
    others.some(
      (other) => !!unsavedWorkReport(other) && keptWorktree(other)?.directory === worktree.directory
    )
  );
}

export function followSessionReuse(
  facts: ReuseFacts,
  ref: WorkRef
): { value: WorkRef } | { reason: Kept } {
  const keep = facts && facts.mode !== 'per_todo' && facts.hasFolder && facts.matterOpen;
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

function lastProbeSearch(row: Pick<FinishedWorker, 'pending' | 'finishedAt'>, now: number) {
  const at = row.pending?.searchedAt;
  return at !== undefined && at >= row.finishedAt && now - at < PROBE_SEARCH_EVERY_MS
    ? at
    : undefined;
}

async function archiveProbeSessions(
  ref: WorkRef,
  directory: string | undefined,
  row: FinishedWorker,
  invoke: Invoke,
  sessions: NeoTodoSessionRepository,
  now: number
): Promise<{ value: Searched } | { reason: Pending }> {
  const searchedAt = lastProbeSearch(row, now);
  if (directory === undefined || searchedAt !== undefined) return { value: { ref, searchedAt } };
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
  const probes = planProbeSessions(found, ref, [scratch, builds]);
  for (const probe of probes) {
    const checked = await readWorkerReleaseStatus(probe, row, invoke);
    if ('reason' in checked) continue;
    await sessions.write('recordProbe', probe, row.todoId);
    const archived = readProbeArchive(await invoke(daemon, 'neo.session.archive', { ref: probe }));
    if ('reason' in archived) return archived;
  }
  return { value: { ref, searchedAt: found && !probes.length ? now : undefined } };
}

function readProbeArchive(
  outcome: OperationOutcome
): { value: Released | 'unsupported' } | { reason: Pending } {
  const reply = outcome.kind === 'completed' ? (outcome.value as { reason?: string }) : null;
  return ['unsupported', 'human_input', 'input_unverified'].includes(reply?.reason ?? '')
    ? { value: 'unsupported' }
    : readNeoTodoArchive(outcome);
}

async function readWorkerReleaseStatus(
  ref: WorkRef,
  row: FinishedWorker,
  invoke: Invoke
): Promise<
  | { value: { ref: WorkRef; folder?: string; archived: boolean; release?: WorkDetail['release'] } }
  | { reason: Kept | Pending }
> {
  const since = checksArchiveInput(ref) ? row.finishedAt : undefined;
  const outcome = await invoke(daemon, 'work.status', {
    ref,
    ...(since !== undefined && { since }),
    ...(ref.daemon && { release: true }),
  }).catch((error: unknown): OperationFailure => {
    if (since === undefined) throw error;
    return { kind: 'failed', code: 'execution_failed', message: errorMessage(error) };
  });
  const status = outcome.kind === 'completed' ? (outcome.value as Result<WorkDetail>) : null;
  const refused =
    since === undefined
      ? null
      : archiveInputRefusal(status, outcome.kind === 'failed' ? outcome.message : undefined);
  if (refused)
    return refused.reason === 'human_input'
      ? { reason: { kept: 'human_input' } }
      : { reason: { code: 'input_unverified', pending: refused.detail } };
  const release = ref.daemon && status?.ok ? status.value.release : undefined;
  if (ref.daemon && !release)
    return { reason: { code: 'input_unverified', pending: 'Worker release state unavailable.' } };
  if (release && !release.owned)
    return {
      reason: { kept: row.target.verb === 'send' ? 'sent_to_existing' : 'not_started_by_us' },
    };
  const archivedSinceDone =
    ref === row.ref && (release?.archivedAt ?? row.archivedAt ?? 0) > row.finishedAt;
  if (archivedSinceDone && status?.ok && !status.value.archived)
    return { reason: { kept: 'reopened' } };
  const directory = status?.ok ? status.value.execution?.directory : undefined;
  return {
    value: {
      ref,
      release,
      folder: !ref.daemon && directory && existsSync(directory) ? directory : undefined,
      archived: status?.ok === true && status.value.archived === true,
    },
  };
}

export function readNeoTodoArchive(
  outcome: OperationOutcome
): { value: Released } | { reason: Pending } {
  const result =
    outcome.kind === 'completed'
      ? (outcome.value as {
          ok?: boolean;
          reason?: string;
          detail?: string;
          value?: { worktree?: { directory?: string; reason?: string } };
        })
      : null;
  if (result?.reason === 'not_started_by_us')
    return { value: { released: { kept: 'not_started_by_us' } } };
  const kept = result?.value?.worktree?.reason;
  const inUse = kept === WORKTREE_IN_USE || kept === WORKTREE_REFERENCED;
  return result?.ok && !inUse && !kept?.startsWith(WORKTREE_UNVERIFIED)
    ? { value: { released: result } }
    : {
        reason: {
          code: inUse
            ? 'worktree_in_use'
            : kept?.startsWith(WORKTREE_UNVERIFIED)
              ? 'worktree_unverified'
              : result?.reason === 'not_delivered'
                ? 'archive_not_delivered'
                : result?.reason === 'input_unverified' ||
                    result?.reason === WORKER_FOLDER_DIRTY ||
                    result?.reason === REMOTE_CONTROL_ON
                  ? result.reason
                  : 'archive_refused',
          pending:
            [result?.reason, result?.detail, kept, result?.value?.worktree?.directory]
              .filter(Boolean)
              .join(': ') || JSON.stringify(result ?? outcome).slice(0, 300),
        },
      };
}

const releaseWorker = (superpipe({})('neo.todo.release-worker') as PipelineAPI)
  .input(['row', 'invoke', 'sessions', 'workerCompact', 'now', 'wake'])
  .pipe(planNeoTodoRelease, 'row', 'result:release')
  .pipe(planReleaseRetry, ['release', 'row', 'now'], 'result:release')
  .pipe(readWorkerReleaseStatus, ['release', 'row', 'invoke'], 'result:release')
  .pipe((checked: { ref: WorkRef; folder?: string }) => checked.folder, 'release', 'folder')
  .pipe((checked: { archived: boolean }) => checked.archived, 'release', 'archivedInApp')
  .pipe(
    async (
      { ref, release }: { ref: WorkRef; release?: WorkDetail['release'] },
      row: FinishedWorker,
      sessions: NeoTodoSessionRepository,
      lookup: WorkerCompact | undefined
    ): Promise<KeptWorker> => {
      const reuse =
        row.releaseScope === null && !release?.released
          ? await sessions.read('reuseFacts', row.todoId)
          : null;
      const decision = followSessionReuse(reuse, ref);
      const adapter = !release && 'reason' in decision ? lookup?.(ref.adapter) : undefined;
      const canCompact = release?.canCompact ?? !!adapter?.compact;
      const cacheUntil = release?.cacheUntil ?? (await adapter?.cacheUntil?.(ref)) ?? null;
      return {
        ref,
        decision,
        hasLookup: !!release || !!lookup,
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
  .pipe(
    archiveProbeSessions,
    ['release', 'folder', 'row', 'invoke', 'sessions', 'now'],
    'result:release'
  )
  .pipe(
    async (
      { ref, searchedAt }: Searched,
      invoke: Invoke,
      archivedInApp: boolean,
      row: FinishedWorker
    ) => {
      const outcome = await invoke(daemon, 'neo.session.archive', {
        ref,
        ...(ref.daemon && { releaseSince: row.finishedAt }),
      });
      const reason =
        outcome.kind === 'completed' ? (outcome.value as { reason?: string })?.reason : undefined;
      if (reason === 'human_input') {
        const kept: Kept = { kept: reason };
        return { reason: kept };
      }
      const archived = readNeoTodoArchive(outcome);
      return 'reason' in archived
        ? { reason: { ...archived.reason, searchedAt, ...(archivedInApp && { archivedInApp }) } }
        : archived;
    },
    ['release', 'invoke', 'archivedInApp', 'row'],
    'result:release'
  )
  .pipe(
    async (
      released: Released,
      row: FinishedWorker,
      wake: Wake | undefined,
      sessions: NeoTodoSessionRepository
    ) => {
      const unsaved = unsavedWorkReport(released.released);
      if (unsaved && wake) {
        const others = await sessions.read('otherReleases', row.todoId);
        if (!unsavedWorkAlreadyTold(released.released, others)) await wake(row, unsaved);
      }
      return { value: released };
    },
    ['release', 'row', 'wake', 'sessions'],
    'result:release'
  )
  .pipe(
    async (released: Released, row: FinishedWorker, sessions: NeoTodoSessionRepository) => {
      await sessions.write('recordReleased', row.todoId, released.released, row.releaseScope);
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
  now: number,
  wake: Wake | undefined
) => Promise<Released | Kept | Pending | Waiting>;

export async function releaseNeoTodoWorkers(
  sessions: NeoTodoSessionRepository,
  invoke: Invoke,
  warn: (message: string, error: unknown) => void,
  now = Date.now(),
  wake?: Wake,
  workerCompact?: WorkerCompact,
  askWorker?: AskWorker
): Promise<void> {
  const rows = await sessions.read('finishedWorkers', now - RELEASE_WINDOW_MS);
  const notified = new Set(
    rows.filter((row) => row.pending?.notified).map((row) => neoWorkerKey(row.ref))
  );
  const leftoversTold = new Set(
    rows.filter((row) => row.pending?.leftoversTold).map((row) => neoWorkerKey(row.ref))
  );
  for (const row of rows) {
    const worker = neoWorkerKey(row.ref);
    try {
      const outcome = await releaseWorker(row, invoke, sessions, workerCompact, now, wake).catch(
        (error: unknown): Pending => ({
          code: 'error',
          pending: errorMessage(error),
        })
      );
      if ('kept' in outcome && outcome.kept === 'kept_for_reuse') {
        await sessions.write('recordReleaseKept', row.todoId, outcome);
      } else if ('kept' in outcome && outcome.kept !== 'bound_to_live_todo') {
        await sessions.write('recordReleased', row.todoId, outcome, row.releaseScope);
      } else if ('pending' in outcome) {
        const pending = {
          code: outcome.code,
          reason: outcome.pending,
          since: row.pending?.since ?? now,
          at: now,
          searchedAt: outcome.searchedAt ?? lastProbeSearch(row, now),
          notified: row.pending?.notified ?? false,
          leftoversTold: leftoversTold.has(worker),
        };
        if (row.pending?.code !== pending.code)
          warn(`Finished todo ${row.todoId} worker archive pending`, pending.reason);
        await sessions.write('recordReleasePending', row.todoId, pending, row.releaseScope);
        const notice = planPendingNotice(pending, {
          notified: notified.has(worker),
          leftoversTold: pending.leftoversTold,
        });
        if (wake && notice) {
          try {
            await wake(row, pendingNoticeText(notice, outcome));
            notified.add(worker);
            if (notice === 'leftovers') {
              if (!outcome.archivedInApp)
                await askWorker?.(row, cleanFolderRequest(pending.reason));
              leftoversTold.add(worker);
            }
            await sessions.write(
              'recordReleasePending',
              row.todoId,
              { ...pending, notified: true, leftoversTold: leftoversTold.has(worker) },
              row.releaseScope
            );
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
