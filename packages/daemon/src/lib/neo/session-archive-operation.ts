import {
  protectWorktree,
  recordWorktreeHistory,
  recordWorktreeKeep,
} from '../work-cleanup/protection.ts';
import { realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { neoToolDescription } from '@hyperneo/prompts';
import { Logger } from '../logger.ts';
import { errorMessage } from '../utils/error-message.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoAsk, NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { Database } from '../../storage/database.ts';
import type { Database as RawDatabase } from '../../storage/sqlite-compat.ts';
import { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import {
  workStartedSessionReads,
  workStartedSessionWrites,
} from '../../storage/repositories/work-started-sessions-worker.ts';
import { isNeoConversationSession } from './publication-read-operation.ts';
import {
  neoTodoSessionReads,
  neoTodoSessionWrites,
} from '../../storage/repositories/neo-todo-session-repository.ts';
import { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { requireArchiveApproval } from './session-archive-approval.ts';
import {
  WorkArchivedSchema,
  type WorkArchived,
  workResultSchema,
  type Result,
  type WorkRef,
  type WorkAdapter,
  type Rejected,
  type WorkDetail,
} from '../drivers/types.ts';
import {
  forwardWork,
  remoteSessionLifecycleTimeout,
  runWorkFolderStatus,
  pickRoute,
  syncLocalSessions,
  reject,
  WorkRefInputSchema,
  type WorkVerbDeps,
} from '../drivers/work-operations.ts';
import { describeLeftovers, type WorkerFolder } from '../drivers/worker-folder-status.ts';
import { WORKER_FOLDER_DIRTY, WORKTREE_REFERENCED } from '../drivers/work-placement.ts';
import { isLocalUser } from '../operations/caller.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';

const ResultSchema = workResultSchema(WorkArchivedSchema);
const InputSchema = WorkRefInputSchema.extend({
  releaseSince: z.number().int().nonnegative().optional(),
  questionId: z.string().min(1).optional(),
});
type Card = { question: NeoQuestion | null; ask: NeoAsk | null };
type Archived = Result<WorkArchived>;
type Deps = WorkVerbDeps & {
  db: Database;
  freshAdapters(): Promise<readonly WorkAdapter[]>;
};
type ArchiveRoute = { daemon: string } | { local: NonNullable<WorkAdapter['archive']> };

export const NEO_TODO_RELEASE_PRINCIPAL = 'neo.todo.release';
const log = new Logger('neo-session-archive');
const HUMAN_INPUT_ADAPTERS = new Set(['claude-desktop', 'codex-desktop', 'hyperneo']);

export const checksArchiveInput = (ref: WorkRef) => HUMAN_INPUT_ADAPTERS.has(ref.adapter);

type ArchiveCaller = OperationCaller & { releaseSince?: number };
const isRelease = (caller: ArchiveCaller) =>
  (caller.source === 'internal' && caller.principal === NEO_TODO_RELEASE_PRINCIPAL) ||
  (caller.device?.kind === 'daemon' && caller.releaseSince !== undefined);

const isArchiveHuman = (caller: OperationCaller) =>
  isLocalUser(caller) && caller.device?.kind !== 'daemon';

async function admitArchiveCaller(
  ref: WorkRef,
  caller: OperationCaller,
  db: RawDatabase,
  approved: boolean
): Promise<Rejected | null> {
  const release = isRelease(caller);
  const peer = caller.device?.kind === 'daemon';
  if (peer && ref.daemon)
    return reject('invalid_place', 'A paired daemon can only archive sessions on this daemon.');
  const binding = caller.sessionId
    ? new NeoRepository(db).getBindingBySession(caller.sessionId)
    : null;
  if (
    !peer &&
    !release &&
    !approved &&
    !isLocalUser(caller) &&
    !isNeoConversationSession(caller, binding)
  )
    return reject('human_only', 'This action needs the user or a bound Neo session.');
  if (release && (await gatewayFor(db).call(neoTodoSessionReads, 'wasNamedByHuman', ref)))
    return reject('human_input', 'A person named this session.');
  const todo = await gatewayFor(db).call(
    neoTodoSessionReads,
    'doingTodoOn',
    ref,
    null,
    release ? ['todo', 'doing', 'blocked'] : ['doing']
  );
  if (todo)
    return reject(
      'live_todo',
      `Todo "${todo.title}" is still working in this session; finish or drop it first.`
    );
  return null;
}

export async function admitSessionArchive(
  ref: WorkRef,
  caller: OperationCaller,
  db: Database,
  startedByUs: boolean,
  approved = false
) {
  const refused = await admitArchiveCaller(ref, caller, db.getDatabase(), approved);
  if (refused) return refused;
  if (!isArchiveHuman(caller) && !startedByUs && !approved)
    return reject('not_started_by_us', 'This session was not started by the daemon.');
  return null;
}

const readStartedByUs = (
  route: ArchiveRoute,
  ref: WorkRef,
  caller: OperationCaller,
  raw: RawDatabase
) =>
  'local' in route && !isArchiveHuman(caller)
    ? gatewayFor(raw).call(workStartedSessionReads, 'startedByUs', ref)
    : true;

export function archiveInputRefusal(
  status: Result<WorkDetail> | null,
  failure?: string
): Rejected | null {
  const humanInput = status?.ok ? status.value.humanInputSince : undefined;
  if (humanInput === false) return null;
  return humanInput === true
    ? reject('human_input', 'The session has human input since the todo finished.')
    : reject(
        'input_unverified',
        failure ??
          (status?.ok === false
            ? status.detail
            : 'The session transcript could not be checked since the todo finished.')
      );
}

export function workerFolderRefusal(folder: Result<WorkerFolder>): Rejected | null {
  if (!folder.ok) return folder;
  return folder.value.state === 'leftovers'
    ? reject(WORKER_FOLDER_DIRTY, describeLeftovers(folder.value))
    : null;
}

async function checkOpenWorktreeSessions(
  directory: string,
  ref: WorkRef,
  adapters: readonly WorkAdapter[]
) {
  const root = await realpath(directory);
  const inside = (path: string) => path === root || path.startsWith(`${root}${sep}`);
  const query = {
    all: true,
    strict: true,
    includeClosed: false,
    limit: Number.MAX_SAFE_INTEGER,
  } as const;
  const groups = await Promise.all(adapters.map((adapter) => adapter.find(query)));
  for (const { ref: other, archived, execution, place } of groups
    .flat()
    .flatMap(({ work }) => work)) {
    if (archived || (other.adapter === ref.adapter && other.id === ref.id)) continue;
    for (const path of [execution?.directory, place.folder]) {
      if (!path) continue;
      if (inside(resolve(path))) return WORKTREE_REFERENCED;
      const canonical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return '';
        throw error;
      });
      if (inside(canonical)) return WORKTREE_REFERENCED;
    }
  }
}

async function archiveSession(
  route: ArchiveRoute,
  ref: WorkRef,
  caller: ArchiveCaller,
  deps: Deps,
  started: boolean,
  raw: RawDatabase,
  approved: boolean
): Promise<Archived> {
  if ('daemon' in route)
    return forwardWork(
      route.daemon,
      'neo.session.archive',
      {
        ref: { adapter: ref.adapter, id: ref.id },
        ...(isRelease(caller) && { releaseSince: caller.releaseSince }),
      },
      ResultSchema,
      deps.remote,
      remoteSessionLifecycleTimeout(ref.adapter)
    );
  try {
    if (caller.device?.kind === 'daemon' && isRelease(caller)) {
      const fence = await gatewayFor(raw).call(
        neoTodoSessionWrites,
        'fenceWorkerRelease',
        ref,
        Date.now()
      );
      if (fence !== 'fenced')
        return reject('live_todo', 'This worker is no longer available for release.');
    }
    const admitRelated = async (related: WorkRef) =>
      !(await admitArchiveCaller(related, caller, raw, approved));
    const admit = async () =>
      (await admitSessionArchive(ref, caller, deps.db, started, approved)) ??
      workerFolderRefusal(await runWorkFolderStatus(ref, deps));
    const status = deps.adapters().find((adapter) => adapter.id === ref.adapter)?.status;
    const checkInput =
      isRelease(caller) && checksArchiveInput(ref)
        ? async () => {
            const since =
              caller.releaseSince ??
              (await gatewayFor(raw).call(workStartedSessionReads, 'archiveInputSince', ref));
            const observed =
              since === null
                ? null
                : await status?.(ref, since).catch((error: unknown) =>
                    reject('input_unverified', errorMessage(error))
                  );
            return archiveInputRefusal(observed ?? null) ?? admit();
          }
        : undefined;
    const checkout =
      ref.adapter === 'claude-desktop' || ref.adapter === 'codex-desktop'
        ? await gatewayFor(raw).call(workStartedSessionReads, 'workerCheckout', ref)
        : null;
    const protect = protectWorktree(deps.db, ref);
    const result = await route.local(
      ref,
      admit,
      async (directory, project) =>
        (await protect(directory, project)) ??
        (checkout
          ? ((await checkOpenWorktreeSessions(directory, ref, await deps.freshAdapters())) ?? {
              checkout,
              recordHistory: (repository: string) => recordWorktreeHistory(deps.db, repository),
            })
          : undefined),
      isRelease(caller) && started ? admitRelated : undefined,
      checkInput,
      isArchiveHuman(caller)
    );
    if (result.ok) {
      try {
        if (ref.adapter !== 'hyperneo') await recordWorktreeKeep(deps.db, result.value.worktree);
        await gatewayFor(raw).call(
          workStartedSessionWrites,
          'recordArchived',
          ref,
          isRelease(caller) ? 'todo release' : 'archive requested'
        );
      } catch (error) {
        log.warn('Archive provenance write failed', ref, error);
      }
    }
    return result;
  } catch (error) {
    return reject('unreachable', error instanceof Error ? error.message : String(error));
  }
}

const runArchive = (superpipe({})('neo.session.archive') as PipelineAPI)
  .input(['ref', 'caller', 'deps', 'questionId'])
  .pipe((deps: Deps) => deps.db.getDatabase(), ['deps'], 'raw')
  .pipe(
    (questionId: string | undefined, caller: OperationCaller, raw: RawDatabase): Card => {
      if (!questionId || isRelease(caller)) return { question: null, ask: null };
      const store = new NeoAskTodoRepository(raw);
      const question = store.getQuestion(questionId);
      return { question, ask: question ? store.getMatter(question.askId) : null };
    },
    ['questionId', 'caller', 'raw'],
    'card'
  )
  .pipe(
    (ref: WorkRef, card: Card, caller: OperationCaller) =>
      requireArchiveApproval(ref, card.question, card.ask, caller.sessionId),
    ['ref', 'card', 'caller'],
    'approved'
  )
  .pipe(
    async (ref: WorkRef, caller: OperationCaller, raw: RawDatabase, approved: boolean) => {
      const refused = await admitArchiveCaller(ref, caller, raw, approved);
      return refused ? { reason: refused } : { value: ref };
    },
    ['ref', 'caller', 'raw', 'approved'],
    'result:outcome'
  )
  .pipe(
    (ref: WorkRef, deps: Deps) => pickRoute('archive', ref, deps.adapters()),
    ['outcome', 'deps'],
    'result:outcome'
  )
  .pipe(readStartedByUs, ['outcome', 'ref', 'caller', 'raw'], 'started')
  .pipe(
    async (
      route: ArchiveRoute,
      ref: WorkRef,
      caller: OperationCaller,
      deps: Deps,
      started: boolean,
      approved: boolean
    ) => {
      const refused =
        'local' in route
          ? await admitSessionArchive(ref, caller, deps.db, started, approved)
          : null;
      return refused ? { reason: refused } : { value: route };
    },
    ['outcome', 'ref', 'caller', 'deps', 'started', 'approved'],
    'result:outcome'
  )
  .pipe(
    archiveSession,
    ['outcome', 'ref', 'caller', 'deps', 'started', 'raw', 'approved'],
    'outcome'
  )
  .pipe(syncLocalSessions, ['outcome', 'ref', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  caller: ArchiveCaller,
  deps: Deps,
  questionId: string | undefined
) => Promise<Archived>;

export function createNeoSessionArchiveOperation(deps: Deps) {
  return defineOperation({
    name: 'neo.session.archive',
    description: neoToolDescription('neo.session.archive'),
    inputSchema: InputSchema,
    resultSchema: ResultSchema,
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute: (input, caller) => {
      const release = isRelease(caller) || caller.device?.kind === 'daemon';
      const archiveCaller: ArchiveCaller =
        release && input.releaseSince !== undefined
          ? { ...caller, releaseSince: input.releaseSince }
          : caller;
      return runArchive(input.ref, archiveCaller, deps, input.questionId);
    },
  });
}
