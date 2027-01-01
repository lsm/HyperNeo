import { basename } from 'node:path';
import { z } from 'zod';
import { SESSION_REUSE_VALUES } from './session-reuse.ts';
import { remoteDaemons } from '../remote-daemons/registry.ts';
import { remoteSessionLifecycleTimeout } from '../drivers/work-operations.ts';
import { fileExists } from '../drivers/file-presence.ts';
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
  WORKTREE_SESSION_PATH_UNVERIFIED,
  WORKTREE_UNVERIFIED,
  WORKTREE_MARKED,
  worktreeKeptUnsaved,
} from '../drivers/work-placement.ts';
import {
  DESKTOP_LOGIN_MISMATCH,
  DESKTOP_STARTER_NOT_RUNNING,
  REMOTE_CONTROL_ON,
  WorkRefSchema,
  WorkArchivedSchema,
} from '../drivers/types.ts';
import type { Result, WorkAdapter, WorkDetail, WorkRef, WorkSummary } from '../drivers/types.ts';
import { workerWorkLocations } from '../work-locations.ts';
import type { OperationFailure, OperationOutcome } from '../operations/invoke.ts';
import { errorMessage } from '../utils/error-message.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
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

const STARTER_NOT_RUNNING = 'starter_not_running';
type Released = { released: unknown };
const KeptSchema = z.object({
  kept: z.enum([
    'named_by_human',
    'bound_to_live_todo',
    'sent_to_existing',
    'not_started_by_us',
    'kept_for_reuse',
    'human_input',
    'reopened',
  ]),
});
type Kept = z.infer<typeof KeptSchema>;
type ReuseFacts = Awaited<ReturnType<NeoTodoSessionRepository['reuseFacts']>>;
const PendingSchema = z.object({
  pending: z.string(),
  archivedInApp: z.literal(true).optional(),
  code: z.enum([
    WORKER_FOLDER_DIRTY,
    DESKTOP_LOGIN_MISMATCH,
    REMOTE_CONTROL_ON,
    'archive_refused',
    'archive_not_delivered',
    STARTER_NOT_RUNNING,
    'input_unverified',
    'worktree_in_use',
    'worktree_unverified',
    'error',
  ]),
  searchedAt: z.number().optional(),
});
type Pending = z.infer<typeof PendingSchema>;
type ReleaseRow = Omit<FinishedWorker, 'target' | 'pending' | 'releaseScope'> & {
  pending: { searchedAt?: number } | null;
  target: Pick<FinishedWorker['target'], 'verb'>;
  reuse: ReuseFacts;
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

export function planNeoTodoRelease(row: ReleaseRow): { value: WorkRef } | { reason: Kept } {
  if (row.target.verb === 'send' && !row.owned) return { reason: { kept: 'sent_to_existing' } };
  if (row.humanNamed) return { reason: { kept: 'named_by_human' } };
  if (row.shared) return { reason: { kept: 'bound_to_live_todo' } };
  if (!row.owned) return { reason: { kept: 'not_started_by_us' } };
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
  const failingFor =
    code === 'archive_not_delivered' ||
    code === STARTER_NOT_RUNNING ||
    code === DESKTOP_LOGIN_MISMATCH
      ? MAX_RETRY_WAIT_MS
      : at - since;
  const retryAt = at + Math.min(failingFor, MAX_RETRY_WAIT_MS);
  return now < retryAt ? { reason: { waiting: retryAt } } : { value: ref };
}

export function planPendingNotice(
  pending: { code: string; since: number; at: number },
  told: { notified: boolean; leftoversTold: boolean }
): 'leftovers' | 'delay' | 'starter' | null {
  if (pending.code === WORKER_FOLDER_DIRTY && !told.leftoversTold) return 'leftovers';
  if (pending.code === STARTER_NOT_RUNNING) return told.notified ? null : 'starter';
  return !told.notified && pending.at - pending.since >= PENDING_NOTICE_MS ? 'delay' : null;
}

const pendingNoticeText = (
  notice: 'leftovers' | 'delay' | 'starter',
  outcome: Pending,
  daemon?: string
) =>
  notice === 'starter'
    ? `cannot be archived: no Claude Desktop starter is running${daemon ? ` on ${daemon}` : ''}. The daemon retries every 10 minutes and archives every waiting Desktop worker by itself once a starter runs; if it stays stopped, the human must send the HyperNeo starter in Claude Desktop one word`
    : notice === 'delay'
      ? `has been pending release for 24 hours: ${outcome.pending}${
          outcome.code === WORKER_FOLDER_DIRTY
            ? '. Decide who can finish delivery or preserve the remaining files and archive the worker'
            : ''
        }`
      : `cannot be archived yet (${outcome.pending}). ${
          outcome.archivedInApp
            ? 'Its session is already archived in its own app, so nobody was asked to clean the folder: decide with the human whether to save or delete the files'
            : 'The daemon asks the worker to clean the folder and archives it once it is clean; step in only if the worker cannot settle the files'
        }`;

const cleanFolderRequest = (pending: string) =>
  `Your session cannot be archived yet (${pending}).\n${NEO_CLEAN_FOLDER_STEPS} If any task changes still need a commit, push or other delivery, tell Neo to reopen the todo and follow the original delivery checks. The daemon archives the session when its folder passes the check.`;

const keptWorktree = (released: unknown) =>
  (
    released as {
      value?: { worktree?: { directory?: string; reason?: string; recoveryDirectory?: string } };
    }
  )?.value?.worktree;

export function unsavedWorkReport(released: unknown): string | null {
  const worktree = keptWorktree(released);
  if (worktree?.recoveryDirectory)
    return `was archived and its local edits are recoverable at ${worktree.recoveryDirectory}`;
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

function lastProbeSearch(row: Pick<ReleaseRow, 'pending' | 'finishedAt'>, now: number) {
  const at = row.pending?.searchedAt;
  return at !== undefined && at >= row.finishedAt && now - at < PROBE_SEARCH_EVERY_MS
    ? at
    : undefined;
}

async function archiveProbeSessions(
  ref: WorkRef,
  directory: string | undefined,
  row: ReleaseRow,
  invoke: Invoke,
  sessions: NeoTodoSessionRepository,
  now: number
): Promise<{ value: Searched } | { reason: Pending }> {
  const searchedAt = lastProbeSearch(row, now);
  if (directory === undefined || searchedAt !== undefined) return { value: { ref, searchedAt } };
  const probes: WorkRef[] = [];
  let complete = true;
  for (const job of [row.todoId, undefined]) {
    const { scratch, builds } = workerWorkLocations(directory, job);
    const outcome = await invoke(daemon, 'work.find', {
      text: basename(scratch),
      localOnly: true,
      limit: 50,
    });
    const found =
      outcome.kind === 'completed'
        ? (outcome.value as Parameters<typeof planProbeSessions>[0])
        : null;
    if (!found) complete = false;
    probes.push(...planProbeSessions(found, ref, [scratch, builds]));
  }
  for (const probe of probes) {
    const checked = await readWorkerReleaseStatus(probe, row, invoke);
    if ('reason' in checked) continue;
    await sessions.write('recordProbe', probe, row.todoId);
    const archived = readProbeArchive(await invoke(daemon, 'neo.session.archive', { ref: probe }));
    if ('reason' in archived) return archived;
  }
  return { value: { ref, searchedAt: complete && !probes.length ? now : undefined } };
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
  row: ReleaseRow,
  invoke: Invoke
): Promise<
  { value: { ref: WorkRef; folder?: string; archived: boolean } } | { reason: Kept | Pending }
> {
  const since = checksArchiveInput(ref) ? row.finishedAt : undefined;
  const outcome = await invoke(
    daemon,
    'work.status',
    since === undefined ? { ref } : { ref, since }
  ).catch((error: unknown): OperationFailure => {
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
  if (
    row.supersededStart !== undefined &&
    ref === row.ref &&
    (!status?.ok ||
      status.value.status !== 'done' ||
      neoWorkerKey(status.value.ref) !== neoWorkerKey(ref))
  )
    return { reason: { kept: 'bound_to_live_todo' } };
  const archivedSinceDone = ref === row.ref && (row.archivedAt ?? 0) > row.finishedAt;
  if (archivedSinceDone && status?.ok && !status.value.archived)
    return { reason: { kept: 'reopened' } };
  const directory = status?.ok ? status.value.execution?.directory : undefined;
  return {
    value: {
      ref,
      folder: directory && (await fileExists(directory)) ? directory : undefined,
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
          value?: {
            worktree?: { directory?: string; reason?: string; recoveryDirectory?: string };
          };
        })
      : null;
  if (result?.reason === 'not_started_by_us')
    return { value: { released: { kept: 'not_started_by_us' } } };
  const kept = result?.value?.worktree?.reason;
  const inUse =
    kept === WORKTREE_IN_USE ||
    kept === WORKTREE_REFERENCED ||
    kept?.startsWith(WORKTREE_SESSION_PATH_UNVERIFIED);
  return result?.ok && !inUse && !kept?.startsWith(WORKTREE_UNVERIFIED)
    ? { value: { released: result } }
    : {
        reason: {
          code: inUse
            ? 'worktree_in_use'
            : kept?.startsWith(WORKTREE_UNVERIFIED)
              ? 'worktree_unverified'
              : result?.reason === 'not_delivered'
                ? result.detail?.startsWith(DESKTOP_STARTER_NOT_RUNNING)
                  ? STARTER_NOT_RUNNING
                  : 'archive_not_delivered'
                : result?.reason === 'input_unverified' ||
                    result?.reason === WORKER_FOLDER_DIRTY ||
                    result?.reason === DESKTOP_LOGIN_MISMATCH ||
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

const releaseWorker = (superpipe({})('work.release') as PipelineAPI)
  .input(['row', 'invoke', 'sessions', 'workerCompact', 'now'])
  .pipe(planNeoTodoRelease, 'row', 'result:release')
  .pipe(readWorkerReleaseStatus, ['release', 'row', 'invoke'], 'result:release')
  .pipe((checked: { ref: WorkRef; folder?: string }) => checked.folder, 'release', 'folder')
  .pipe((checked: { archived: boolean }) => checked.archived, 'release', 'archivedInApp')
  .pipe((checked: { ref: WorkRef }) => ({ value: checked.ref }), 'release', 'result:release')
  .pipe(
    async (
      ref: WorkRef,
      row: ReleaseRow,
      lookup: WorkerCompact | undefined
    ): Promise<KeptWorker> => {
      const { reuse } = row;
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
    ['release', 'row', 'workerCompact'],
    'kept'
  )
  .pipe(planKeptWorker, ['kept', 'now'], 'result:release')
  .pipe(
    async (ref: WorkRef, sessions: NeoTodoSessionRepository, row: ReleaseRow) => {
      const fence = await sessions.write(
        'fenceWorkerRelease',
        ref,
        Date.now(),
        row.supersededStart === undefined ? 'finished todo' : 'superseded worker',
        row.supersededStart
      );
      if (fence === 'not_started_by_us') {
        const kept: Kept = { kept: 'not_started_by_us' };
        return { reason: kept };
      }
      return fence === 'fenced'
        ? { value: ref }
        : { reason: { kept: 'bound_to_live_todo' as const } };
    },
    ['release', 'sessions', 'row'],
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
      row: ReleaseRow
    ) => {
      const outcome = await invoke(
        { ...daemon, releaseRequiresCleanFolder: row.requireCleanFolder && !archivedInApp },
        'neo.session.archive',
        { ref }
      );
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
  .endAsync('release') as (
  row: ReleaseRow,
  invoke: Invoke,
  sessions: NeoTodoSessionRepository,
  workerCompact: WorkerCompact | undefined,
  now: number
) => Promise<Released | Kept | Pending>;

const ReleaseInput = z.object({
  ref: WorkRefSchema.omit({ daemon: true }).strict(),
  todoId: z.string().min(1),
  sent: z.boolean(),
  humanNamed: z.boolean(),
  shared: z.boolean(),
  finishedAt: z.number().int().nonnegative(),
  requireCleanFolder: z.literal(true).optional(),
  lastUse: z.number().int(),
  searchedAt: z.number().optional(),
  reuse: z
    .object({ mode: z.enum(SESSION_REUSE_VALUES), matterOpen: z.boolean(), hasFolder: z.boolean() })
    .nullable(),
});
const ReleaseResult = z.union([
  KeptSchema,
  PendingSchema,
  z.object({
    released: z.union([z.object({ ok: z.literal(true), value: WorkArchivedSchema }), KeptSchema]),
  }),
]);

export function createWorkerReleaseOperation(
  repository: () => NeoTodoSessionRepository,
  invoke: Invoke,
  lookup: WorkerCompact
) {
  return defineOperation({
    name: 'work.release',
    description: 'Run worker release on the daemon hosting a paired session.',
    inputSchema: ReleaseInput,
    resultSchema: ReleaseResult,
    policy: { safetyClass: 'mutate', roles: [] },
    execute: async (input, caller) => {
      if (caller.source !== 'rpc' || caller.device?.kind !== 'daemon')
        throw new Error('Worker release requires a paired daemon.');
      const sessions = repository();
      const facts = await sessions.read('releaseState', input.ref);
      const row: ReleaseRow = {
        ...input,
        ...facts,
        requireCleanFolder: input.requireCleanFolder === true,
        humanNamed: facts.humanNamed || input.humanNamed,
        shared: facts.shared || input.shared,
        target: { verb: input.sent ? 'send' : 'start' },
        reuse: facts.released ? null : input.reuse,
        pending: { searchedAt: input.searchedAt },
      };
      const run: Invoke = (actor, name, args) =>
        invoke({ ...actor, releaseSince: input.finishedAt }, name, args);
      return ReleaseResult.parse(await releaseWorker(row, run, sessions, lookup, Date.now()));
    },
  });
}

async function routeWorkerRelease(
  row: FinishedWorker,
  invoke: Invoke,
  sessions: NeoTodoSessionRepository,
  lookup: WorkerCompact | undefined,
  now: number
) {
  const retry = planReleaseRetry(row.ref, row, now);
  if ('reason' in retry) return retry.reason;
  const { daemon: host, ...ref } = row.ref;
  const reuse = row.releaseScope === null ? await sessions.read('reuseFacts', row.todoId) : null;
  if (!host) return releaseWorker({ ...row, reuse }, invoke, sessions, lookup, now);
  const input: z.infer<typeof ReleaseInput> = {
    ref,
    todoId: row.todoId,
    sent: row.target.verb === 'send',
    humanNamed: row.humanNamed || (await sessions.read('wasNamedByHuman', row.ref)),
    shared:
      row.shared ||
      !!(await sessions.read('doingTodoOn', row.ref, null, ['todo', 'doing', 'blocked'])),
    lastUse: row.lastUse,
    finishedAt: row.finishedAt,
    ...(row.requireCleanFolder && { requireCleanFolder: true }),
    searchedAt: row.pending?.searchedAt,
    reuse,
  };
  return ReleaseResult.parse(
    await remoteDaemons.invoke(host, 'work.release', input, {
      timeoutMs: remoteSessionLifecycleTimeout(ref.adapter) ?? 60_000,
    })
  );
}

export async function releaseNeoTodoWorkers(
  sessions: NeoTodoSessionRepository,
  invoke: Invoke,
  warn: (message: string, error: unknown) => void,
  now = Date.now(),
  wake?: Wake,
  workerCompact?: WorkerCompact,
  askWorker?: AskWorker
): Promise<void> {
  if (!(await sessions.mayHaveWorkersToRelease())) return;
  const rows = await sessions.read('finishedWorkers', now - RELEASE_WINDOW_MS);
  const notified = new Set(
    rows.filter((row) => row.pending?.notified).map((row) => neoWorkerKey(row.ref))
  );
  const starterTold = new Set(
    rows
      .filter((row) => row.pending?.code === STARTER_NOT_RUNNING && row.pending.notified)
      .map((row) => row.ref.daemon ?? '')
  );
  const leftoversTold = new Set(
    rows.filter((row) => row.pending?.leftoversTold).map((row) => neoWorkerKey(row.ref))
  );
  for (const row of rows) {
    const worker = neoWorkerKey(row.ref);
    try {
      let outcome: Pending | Waiting | Kept | Released;
      try {
        outcome = await routeWorkerRelease(row, invoke, sessions, workerCompact, now);
        if ('released' in outcome) {
          const unsaved = unsavedWorkReport(outcome.released);
          if (unsaved && wake) {
            const others = await sessions.read('otherReleases', row.todoId);
            if (!unsavedWorkAlreadyTold(outcome.released, others)) await wake(row, unsaved);
          }
          await sessions.write('recordReleased', row.todoId, outcome.released, row.releaseScope);
        }
      } catch (error) {
        outcome = { code: 'error', pending: errorMessage(error) };
      }
      if ('kept' in outcome && outcome.kept === 'kept_for_reuse') {
        await sessions.write('recordReleaseKept', row.todoId, outcome);
      } else if ('kept' in outcome && outcome.kept !== 'bound_to_live_todo') {
        await sessions.write('recordReleased', row.todoId, outcome, row.releaseScope);
      } else if ('pending' in outcome) {
        const reasonChanged = row.pending?.code !== outcome.code;
        if (reasonChanged) notified.delete(worker);
        const pending = {
          code: outcome.code,
          reason: outcome.pending,
          since: row.pending?.since ?? now,
          at: now,
          searchedAt: outcome.searchedAt ?? lastProbeSearch(row, now),
          notified: !reasonChanged && (row.pending?.notified ?? false),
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
            const host = row.ref.daemon ?? '';
            if (notice !== 'starter' || !starterTold.has(host))
              await wake(row, pendingNoticeText(notice, outcome, row.ref.daemon));
            if (notice === 'starter') starterTold.add(host);
            if (notice === 'leftovers') {
              if (!outcome.archivedInApp)
                await askWorker?.(row, cleanFolderRequest(pending.reason));
              leftoversTold.add(worker);
            } else {
              notified.add(worker);
            }
            await sessions.write(
              'recordReleasePending',
              row.todoId,
              {
                ...pending,
                notified: notified.has(worker),
                leftoversTold: leftoversTold.has(worker),
              },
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
