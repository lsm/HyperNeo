import { parseThinking } from '@hyperneo/shared/thinking';
import { COMPACT_SUMMARY_COMMAND } from '../agent/message-queue.ts';
import { WORKER_COMPACTION_TIMEOUT_MS } from './worker-compaction.ts';
import type { AgentSession } from '../agent/agent-session.ts';
import { withWorkerProvenance } from './worker-provenance.ts';
import { ClaudeSettingsPolicyError, installClaudeNativeWrites } from './claude-native-writes.ts';
import { releaseWorkerSandbox, workerSandboxOn } from './worker-sandbox.ts';
import { WorktreeManager } from '../worktree-manager.ts';
import { gitWorktreeProject } from './worktree-project.ts';
import { getWorktreeBaseDir } from '../worktree-path-utils.ts';
import { sdkMessageBodyAt } from '../../storage/repositories/sdk-message-body-read.ts';
import { workStartPreparation, type WorkExecutionPreparer } from './start-preparation.ts';
import { workExecutionLocation } from './execution-location.ts';
import { basename, join, resolve, sep } from 'node:path';
import type { PendingUserQuestion, WorkspaceHistoryEntry } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { usageLedgerReads } from '../../storage/repositories/usage-ledger-worker.ts';
import type { Database as BunDatabase } from '../../storage/sqlite-compat.ts';
import type { WorkChatMatch } from '../../storage/work-chat-search.ts';
import type { MailboxHandoffOutcome } from '../mailbox/handoff.ts';
import type { MailboxDeliveryMode } from '../mailbox/entry.ts';
import { sessionUnavailable } from '../session-resolution/session-lookup.ts';
import { withReplyLine } from '../messaging/session-reply.ts';
import { ModelUnavailableError } from '../session/session-lifecycle.ts';
import { DesktopModelsExhaustedError } from '../session/desktop-model-chain.ts';
import { matchChatsBy } from './match-chats.ts';
import { withChatEvidence } from './places.ts';
import { selectLocalStartFolder } from './start-folder.ts';
import { workStartConfiguration } from './start-configuration.ts';
import type {
  FindQuery,
  PlaceGroup,
  Rejected,
  Result,
  StartRequest,
  WorkAdapter,
  WorkCallContext,
  WorkDelivery,
  WorkTurnFact,
  WorkDetail,
  WorkInput,
  WorkRef,
  WorkSessionFact,
  WorkStarted,
  WorkStatus,
  WorkSummary,
  WorkWithdrawal,
} from './types.ts';
import { readHyperneoTodoEvidence } from './hyperneo-todo-evidence.ts';
import {
  boundExchange,
  exchangeEntry,
  INPUTS_AFTER,
  RECENT_INPUTS,
  recentWorkInputs,
  withExchange,
  workEntryTime,
  workInput,
} from './work-messages.ts';
import { reject } from './work-operations.ts';
import { readWorkerLastTurn } from '../../storage/repositories/work-started-sessions-worker.ts';
import { DESKTOP_WORKER_TEMPLATE_KEY } from '../desktop/worker-profile.ts';
import { ExclusiveWorkspaceError } from './exclusive-worker-workspace.ts';

const OPEN = `status IN ('active', 'paused', 'pending_worktree_choice')`;
const OWN_SESSIONS = `space_id IS NULL AND room_id IS NULL AND id NOT LIKE 'neo:%' AND type IN ('worker', 'general')`;
const FOLDER =
  "COALESCE(main_repo_path, json_extract(metadata, '$.executionProjectPath'), workspace_path)";
const PROCESSING = `CASE WHEN json_valid(processing_state) THEN CASE
  WHEN json_extract(processing_state, '$.status') = 'interrupted'
    AND json_extract(processing_state, '$.reason') = 'restart' THEN 'interrupted_by_restart'
  ELSE json_extract(processing_state, '$.status') END END`;
const SESSION_COLUMNS = `id, title, status, ${FOLDER} AS folder, last_active_at AS lastActiveAt,
  ${PROCESSING} AS processing,
  CASE WHEN json_extract(metadata, '$.queryFailureEpisode.failed') = 1
    THEN json_extract(metadata, '$.queryFailureEpisode.id') END AS queryFailureId,
  json_extract(metadata, '$.queryFailureEpisode.error') AS queryFailureError`;
const SESSIONS_PER_PLACE = 20;
const CLOSED_SESSIONS = 500;
const REPLY_LIMIT = 4_000;
const LANDED_INPUT = `message_type = 'user' AND parent_tool_use_id IS NULL
  AND COALESCE(send_status, 'consumed') = 'consumed'
  AND COALESCE(input_kind, '') <> 'system'
  AND COALESCE(first_block_type, 'text') = 'text'`;

export interface HyperneoPlaceRow {
  folder: string | null;
  openCount: number;
  archivedCount: number;
  known: number;
  lastActiveAt: string | null;
}

export interface HyperneoSessionRow {
  id: string;
  title: string;
  status: string;
  folder: string | null;
  processing: string | null;
  lastActiveAt: string | null;
  toolProfile?: string | null;
  pendingQuestionJson?: string | null;
  branch?: string | null;
  directory?: string | null;
  queryFailureId?: string | null;
  queryFailureError?: string | null;
}

export async function compactHyperneoWorker(
  session: Pick<AgentSession, 'getProcessingState' | 'messageQueue' | 'ensureQueryStarted'>,
  onCompacted: (listener: () => void) => () => void
): Promise<Result<{ compacted: boolean }>> {
  const queue = session.messageQueue;
  const idle = () =>
    session.getProcessingState().status === 'idle' &&
    queue.size() === 0 &&
    !queue.hasOutstandingInternalCompaction();
  if (!idle()) return reject('busy', 'The HyperNeo session still has work to process.');

  const completed = Promise.withResolvers<Result<{ compacted: boolean }>>();
  const startup = new AbortController();
  const id = crypto.randomUUID();
  let enqueued = false;
  const unconfirmed = () =>
    completed.resolve(reject('not_delivered', 'The HyperNeo session did not confirm compaction.'));
  const unsubscribe = onCompacted(() => {
    if (enqueued) completed.resolve({ ok: true, value: { compacted: true } });
  });
  const timeout = setTimeout(() => {
    startup.abort();
    unconfirmed();
  }, WORKER_COMPACTION_TIMEOUT_MS);
  try {
    const enqueue = async () => {
      if (!queue.isRunning()) await session.ensureQueryStarted(startup.signal);
      if (startup.signal.aborted) return;
      if (!idle()) {
        completed.resolve(reject('busy', 'The HyperNeo session still has work to process.'));
        return;
      }
      if (!queue.isRunning()) return unconfirmed();
      enqueued = true;
      await queue.enqueueWithId(id, COMPACT_SUMMARY_COMMAND, true, {
        durable: true,
        prepend: true,
      });
    };
    void enqueue().catch(() => {
      if (!queue.hasOutstandingInternalCompaction()) unconfirmed();
    });
    return await completed.promise;
  } finally {
    clearTimeout(timeout);
    unsubscribe();
    queue.remove(id);
  }
}

const HYPERNEO_PERMISSION_MODES = ['bypassPermissions', 'acceptEdits'] as const;
type HyperneoPermissionMode = (typeof HYPERNEO_PERMISSION_MODES)[number];

export interface HyperneoSessionControl {
  compact?: WorkAdapter['compact'];
  rename?: WorkAdapter['rename'];
  archive?: WorkAdapter['archive'];
  unarchive?: WorkAdapter['unarchive'];
  withdraw?: (
    sessionId: string,
    queuedSubmissionId: string,
    from: string
  ) => Promise<Result<WorkWithdrawal>>;
  create(
    workspacePath: string,
    title: string,
    model?: string,
    provider?: string,
    effort?: string,
    inPlace?: boolean,
    prepared?: { sessionId: string; projectPath: string },
    workerTemplate?: string,
    permissionMode?: HyperneoPermissionMode,
    exclusiveWorkspace?: true
  ): Promise<string>;
  resolveModel(model: string, provider?: string): Promise<{ id: string; provider: string } | null>;
  resolveDefaultModel?(): Promise<{ id: string; provider: string } | null>;
  desktopStartModel?(sessionId: string): string | undefined;
  effort?(sessionId: string): string | null;
  model(sessionId: string): string | null;
  provider?(sessionId: string): string | null;
  chooseWorktree(sessionId: string): Promise<void>;
  announce(sessionId: string): void;
  interrupt(sessionId: string): boolean | Promise<boolean>;
  dropRestartResume(sessionId: string): Promise<boolean>;
}

export interface HyperneoAdapterDeps {
  readTurnFacts: (sessionId: string, cursor?: string, limit?: number) => Promise<WorkTurnFact[]>;
  readTurnEnds: (sessionId: string, since: number) => Promise<NonNullable<WorkDetail['turnEnds']>>;
  prepareExecution?: WorkExecutionPreparer;
  worktreeBaseDir?: (projectPath: string) => string;
  projects?: () => NonNullable<WorkspaceHistoryEntry['project']>[];
  db: () => BunDatabase;
  machine: string;
  searchChats: (text: string) => Promise<readonly WorkChatMatch[]>;
  handoff: (
    sessionId: string,
    message: string,
    from: string,
    messageUuid: string,
    deliveryMode?: MailboxDeliveryMode,
    once?: boolean
  ) => Promise<MailboxHandoffOutcome>;
  sessions: HyperneoSessionControl;
  neoFolder: () => string;
  folderExists: (folder: string) => boolean;
  makeFolder: (folder: string) => void;
  homeDir: string;
}

export interface HyperneoLastResult {
  reply: string | null;
  failed: number | null;
  at: string | null;
}

type Gate<Value> = { value: Value } | { reason: Rejected };

export function hyperneoCacheUntil(
  turn: { at: number; oneHourCache: boolean } | null,
  provider: string | null | undefined
): number | null {
  if (!turn) return null;
  const claude = (provider ?? 'anthropic') === 'anthropic';
  return turn.at + (claude && !turn.oneHourCache ? 5 * 60_000 : 60 * 60_000);
}

export function hyperneoWorkStatus(status: string, processing: string | null): WorkStatus {
  if (status === 'archived' || status === 'ended' || processing === 'interrupted') return 'stopped';
  if (processing === 'interrupted_by_restart') return 'queued';
  if (status === 'pending_worktree_choice' || processing === 'waiting_for_input')
    return 'needs_you';
  if (processing === 'processing') return 'running';
  return processing === 'queued' || processing === 'rate_limit_cooldown' ? 'queued' : 'done';
}

function timestamp(value: string | null): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function placeName(folder: string | null): string {
  return folder ? basename(folder.replace(/[\\/]+$/, '')) || folder : 'Chats';
}

export function readHyperneoPlaces(db: BunDatabase): HyperneoPlaceRow[] {
  return db
    .prepare(
      `SELECT folder, SUM(open) AS openCount, SUM(archived) AS archivedCount, MAX(known) AS known,
         MAX(lastActiveAt) AS lastActiveAt
         FROM (
           SELECT ${FOLDER} AS folder, CASE WHEN ${OPEN} THEN 1 ELSE 0 END AS open,
             CASE WHEN status = 'archived' THEN 1 ELSE 0 END AS archived, 0 AS known,
             last_active_at AS lastActiveAt
             FROM sessions WHERE ${OWN_SESSIONS}
           UNION ALL
           SELECT path, 0, 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', last_used_at / 1000.0, 'unixepoch')
             FROM workspace_history
         )
        GROUP BY folder`
    )
    .all() as HyperneoPlaceRow[];
}

export function readHyperneoSessions(
  db: BunDatabase,
  includeClosed: boolean,
  idPrefix = ''
): HyperneoSessionRow[] {
  return db
    .prepare(
      `SELECT * FROM (
         SELECT ${SESSION_COLUMNS} FROM sessions WHERE ${OWN_SESSIONS} AND ${OPEN}
           AND substr(id, 1, length(?2)) = ?2
         UNION ALL
         SELECT * FROM (SELECT ${SESSION_COLUMNS} FROM sessions
           WHERE ${OWN_SESSIONS} AND ?1 = 1 AND NOT ${OPEN}
             AND substr(id, 1, length(?2)) = ?2
           ORDER BY lastActiveAt DESC LIMIT ${CLOSED_SESSIONS}))
       ORDER BY lastActiveAt DESC`
    )
    .all(includeClosed ? 1 : 0, idPrefix) as HyperneoSessionRow[];
}

export function withSessionLoad(work: WorkSummary): WorkSummary {
  const busy = work.status === 'running' || work.status === 'queued';
  return busy ? { ...work, busy: true as const } : work;
}

export function hyperneoSessionFact(row: HyperneoSessionRow): WorkSessionFact {
  const status = hyperneoWorkStatus(row.status, row.processing);
  return {
    id: row.id,
    name: row.title,
    status: row.queryFailureId && status !== 'stopped' ? 'failed' : status,
    ...(row.status === 'archived' || row.status === 'ended' ? { archived: true } : {}),
    lastActivityAt: timestamp(row.lastActiveAt),
  };
}

function toWork(row: HyperneoSessionRow, machine: string): WorkSummary {
  const { id, name, ...fact } = hyperneoSessionFact(row);
  return {
    ref: { adapter: 'hyperneo', id },
    title: name,
    place: { machine, ...(row.folder ? { folder: row.folder } : {}), name: placeName(row.folder) },
    ...fact,
    link: `/session/${row.id}`,
  };
}

export function buildHyperneoGroups(
  places: readonly HyperneoPlaceRow[],
  sessions: readonly HyperneoSessionRow[],
  query: FindQuery,
  deps: Pick<HyperneoAdapterDeps, 'machine'>,
  matched: ReadonlyMap<string, WorkChatMatch>,
  projects: NonNullable<WorkspaceHistoryEntry['project']>[] = []
): PlaceGroup[] {
  const machine = deps.machine;
  const text = query.text?.toLowerCase();
  return places
    .filter((place) => !query.folder || place.folder === query.folder)
    .filter((place) => query.includeClosed || place.openCount > 0 || place.known > 0)
    .flatMap((place) => {
      const project = projects.find((project) => project.folders.includes(place.folder ?? ''));
      const toolProject = project
        ? { id: `hyperneo:${project.id}`, name: project.name }
        : undefined;
      const placeMatches =
        !text ||
        `${project?.name ?? placeName(place.folder)} ${place.folder ?? ''}`
          .toLowerCase()
          .includes(text);
      const work = sessions
        .filter((session) => session.folder === place.folder)
        .filter((session) => !query.idPrefix || session.id.startsWith(query.idPrefix))
        .filter(
          (session) =>
            placeMatches ||
            matched.has(session.id) ||
            session.title.toLowerCase().includes(text ?? '')
        )
        .map((session) =>
          withSessionLoad(withChatEvidence(toWork(session, machine), matched.get(session.id)))
        )
        .sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
        .slice(0, query.all ? undefined : SESSIONS_PER_PLACE);
      if ((query.idPrefix || !placeMatches) && work.length === 0) return [];
      return [
        {
          place: {
            machine,
            ...(place.folder ? { folder: place.folder } : {}),
            name: project?.name ?? placeName(place.folder),
            ...(toolProject ? { toolProject } : {}),
          },
          lastActivityAt: timestamp(place.lastActiveAt),
          openCount: place.openCount,
          archivedCount: place.archivedCount,
          adapters: ['hyperneo'],
          work: work.map((item) => ({
            ...item,
            place: { ...item.place, ...(toolProject ? { toolProject } : {}) },
          })),
        },
      ];
    });
}

export function loadHyperneoPlaces(deps: HyperneoAdapterDeps): HyperneoPlaceRow[] {
  return readHyperneoPlaces(deps.db());
}

export function loadHyperneoSessions(
  query: FindQuery,
  deps: HyperneoAdapterDeps
): HyperneoSessionRow[] {
  return readHyperneoSessions(deps.db(), query.includeClosed, query.idPrefix);
}

export function matchHyperneoSessions(
  chats: readonly WorkChatMatch[]
): ReadonlyMap<string, WorkChatMatch> {
  return matchChatsBy(chats, (chat) => (chat.taskId === null ? chat.sessionId : null));
}

export function skipSpaceQuery(query: FindQuery): { value: FindQuery } | { reason: PlaceGroup[] } {
  return query.spaceId ? { reason: [] } : { value: query };
}

function insideNeo(folder: string | null, root: string): boolean {
  return !!folder && folder.startsWith(`${root}${sep}`);
}

export function foldNeoPlaces(
  places: readonly HyperneoPlaceRow[],
  root: string
): HyperneoPlaceRow[] {
  const folded = new Map<string | null, HyperneoPlaceRow>();
  for (const place of places) {
    const folder = insideNeo(place.folder, root) ? root : place.folder;
    const seen = folded.get(folder);
    folded.set(
      folder,
      seen
        ? {
            folder,
            openCount: seen.openCount + place.openCount,
            archivedCount: seen.archivedCount + place.archivedCount,
            known: Math.max(seen.known, place.known),
            lastActiveAt:
              (seen.lastActiveAt ?? '') > (place.lastActiveAt ?? '')
                ? seen.lastActiveAt
                : place.lastActiveAt,
          }
        : { ...place, folder }
    );
  }
  return [...folded.values()];
}

export function foldNeoSessions(
  sessions: readonly HyperneoSessionRow[],
  root: string
): HyperneoSessionRow[] {
  return sessions.map((session) =>
    insideNeo(session.folder, root) ? { ...session, folder: root } : session
  );
}

const runHyperneoFind = (superpipe({})('hyperneo-find-work') as PipelineAPI)
  .input(['query', 'deps', 'chats'])
  .pipe(skipSpaceQuery, 'query', 'result:groups')
  .pipe(loadHyperneoPlaces, 'deps', 'rawPlaces')
  .pipe(loadHyperneoSessions, ['query', 'deps'], 'rawSessions')
  .pipe((deps: HyperneoAdapterDeps) => deps.neoFolder(), 'deps', 'neoRoot')
  .pipe(foldNeoPlaces, ['rawPlaces', 'neoRoot'], 'places')
  .pipe(foldNeoSessions, ['rawSessions', 'neoRoot'], 'sessions')
  .pipe(matchHyperneoSessions, 'chats', 'matched')
  .pipe((deps: HyperneoAdapterDeps) => deps.projects?.() ?? [], 'deps', 'projects')
  .pipe(
    buildHyperneoGroups,
    ['places', 'sessions', 'query', 'deps', 'matched', 'projects'],
    'groups'
  )
  .end('groups') as (
  query: FindQuery,
  deps: HyperneoAdapterDeps,
  chats: readonly WorkChatMatch[]
) => PlaceGroup[];

export function hyperneoSessionBusy(row: HyperneoSessionRow): boolean {
  const status = hyperneoWorkStatus(row.status, row.processing);
  return status === 'running' || status === 'queued';
}

export function readHyperneoSession(db: BunDatabase, id: string): HyperneoSessionRow | null {
  const row = db
    .prepare(
      `SELECT ${SESSION_COLUMNS}, json_extract(config, '$.toolProfile') AS toolProfile,
         CASE WHEN json_valid(processing_state)
           THEN json_extract(processing_state, '$.pendingQuestion') END AS pendingQuestionJson,
         COALESCE(worktree_branch, git_branch) AS branch,
         COALESCE(worktree_path, workspace_path) AS directory
         FROM sessions WHERE id = ? AND ${OWN_SESSIONS}`
    )
    .get(id) as HyperneoSessionRow | null | undefined;
  return row ?? null;
}

export function readHyperneoLastResult(db: BunDatabase, id: string): HyperneoLastResult | null {
  const row = db
    .prepare(
      `SELECT json_extract(${sdkMessageBodyAt('sdk_messages.rowid')}, '$.result') AS reply, json_extract(${sdkMessageBodyAt('sdk_messages.rowid')}, '$.is_error') AS failed,
              timestamp AS at
         FROM sdk_messages WHERE session_id = ? AND message_type = 'result' AND parent_tool_use_id IS NULL
          AND COALESCE(internal_compaction_turn, 0) = 0
        ORDER BY timestamp DESC LIMIT 1`
    )
    .get(id) as HyperneoLastResult | null | undefined;
  return row ?? null;
}

export function hyperneoInputText(message: string): string {
  const content = (JSON.parse(message) as { message?: { content?: unknown } }).message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .flatMap((block: { type?: string; text?: string }) =>
          block.type === 'text' && block.text ? [block.text] : []
        )
        .join(' ')
    : '';
}

export function readHyperneoInputs(db: BunDatabase, id: string, since?: number): WorkInput[] {
  const rows = (
    since === undefined
      ? db
          .prepare(
            `SELECT sdk_uuid AS inputId, timestamp, ${sdkMessageBodyAt('sdk_messages.rowid')} AS message FROM sdk_messages
              WHERE session_id = ? AND ${LANDED_INPUT} ORDER BY timestamp DESC LIMIT ${RECENT_INPUTS}`
          )
          .all(id)
          .reverse()
      : db
          .prepare(
            `SELECT sdk_uuid AS inputId, timestamp, ${sdkMessageBodyAt('sdk_messages.rowid')} AS message FROM sdk_messages
              WHERE session_id = ? AND timestamp > ? AND ${LANDED_INPUT}
              ORDER BY timestamp ASC LIMIT ${INPUTS_AFTER}`
          )
          .all(id, new Date(since).toISOString())
  ) as { inputId: string; timestamp: string; message: string }[];
  const inputs = rows.flatMap((row) => {
    const input = workInput(
      workEntryTime(row.timestamp),
      hyperneoInputText(row.message),
      JSON.parse(row.message).inputKind === 'human',
      row.inputId
    );
    return input ? [input] : [];
  });
  return recentWorkInputs(inputs, since);
}

type HyperneoExchangeRow = { timestamp: string; message: string; message_type: string };

function projectHyperneoExchange(rows: HyperneoExchangeRow[], since: number) {
  const entries = rows.flatMap((row) => {
    const user = row.message_type === 'user';
    const raw = user
      ? hyperneoInputText(row.message)
      : (JSON.parse(row.message).result as string | undefined);
    const text = raw?.trim() || (user ? '[Non-text input]' : '[No written result]');
    const entry = exchangeEntry(workEntryTime(row.timestamp), user ? 'user' : 'agent', text, since);
    return entry ? [entry] : [];
  });
  return boundExchange(entries, rows.length > 40);
}

export function readHyperneoExchange(db: BunDatabase, id: string, since: number) {
  const rows = db
    .prepare(
      `SELECT timestamp, ${sdkMessageBodyAt('sdk_messages.rowid')} AS message, message_type FROM sdk_messages
      WHERE session_id = ? AND timestamp > ? AND parent_tool_use_id IS NULL
        AND COALESCE(internal_compaction_turn, 0) = 0
        AND (message_type = 'result' OR (message_type = 'user'
          AND COALESCE(send_status, 'consumed') = 'consumed'
          AND COALESCE(first_block_type, 'text') <> 'tool_result'))
      ORDER BY timestamp DESC, rowid DESC LIMIT 41`
    )
    .all(id, new Date(since).toISOString())
    .reverse() as HyperneoExchangeRow[];
  return projectHyperneoExchange(rows, since);
}

export function requireHyperneoSession(
  ref: WorkRef,
  deps: HyperneoAdapterDeps
): Gate<HyperneoSessionRow> {
  const row = readHyperneoSession(deps.db(), ref.id);
  return row ? { value: row } : { reason: reject('not_found', `No HyperNeo session ${ref.id}.`) };
}

export function requireOpenHyperneoSession(row: HyperneoSessionRow): Gate<HyperneoSessionRow> {
  return sessionUnavailable(row.status)
    ? {
        reason: reject(
          'not_open',
          `Session ${row.id} is ${row.status} and cannot receive messages.`
        ),
      }
    : { value: row };
}

function requireRunningHyperneoTurn(row: HyperneoSessionRow): Gate<HyperneoSessionRow> {
  return hyperneoWorkStatus(row.status, row.processing) === 'running'
    ? { value: row }
    : { reason: reject('not_open', `Session ${row.id} has no running turn to steer.`, true) };
}

export async function describeHyperneoWork(
  row: HyperneoSessionRow,
  deps: HyperneoAdapterDeps,
  since?: number
): Promise<Result<WorkDetail>> {
  const work = toWork(row, deps.machine);
  const model = deps.sessions.model(row.id);
  const provider = deps.sessions.provider?.(row.id);
  const effort = deps.sessions.effort?.(row.id);
  const turnEnds = since === undefined ? [] : await deps.readTurnEnds(row.id, since);
  const last = row.queryFailureId
    ? { reply: row.queryFailureError, failed: 1, at: row.lastActiveAt }
    : readHyperneoLastResult(deps.db(), row.id);
  return {
    ok: true,
    value: {
      ...work,
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(effort ? { effort } : {}),
      ...(turnEnds.length ? { turnEnds } : {}),
      status: work.status === 'done' && last?.failed ? 'failed' : work.status,
      ...(last?.reply
        ? { lastReply: last.reply.slice(0, REPLY_LIMIT), lastReplyAt: timestamp(last.at) }
        : {}),
      recentInputs: readHyperneoInputs(deps.db(), row.id, since),
      ...(row.branch ? { branches: [row.branch] } : {}),
      ...workExecutionLocation(row.directory ?? undefined, deps.machine),
      ...withExchange(
        since === undefined ? undefined : readHyperneoExchange(deps.db(), row.id, since)
      ),
    },
  };
}

function withHyperneoPendingQuestion(
  outcome: Result<WorkDetail>,
  row: HyperneoSessionRow
): Result<WorkDetail> {
  if (
    !outcome.ok ||
    outcome.value.status !== 'needs_you' ||
    row.processing !== 'waiting_for_input' ||
    !row.pendingQuestionJson
  )
    return outcome;
  const pending = JSON.parse(row.pendingQuestionJson) as PendingUserQuestion;
  const [first, ...rest] = pending.questions;
  if (!first) return outcome;
  const text = rest.length
    ? pending.questions
        .map(({ question, options }) =>
          [question, ...options.map(({ label }) => `- ${label}`)].join('\n')
        )
        .join('\n\n')
    : first.question;
  return {
    ok: true,
    value: {
      ...outcome.value,
      turnQuestion: {
        id: pending.toolUseId,
        at: pending.askedAt,
        text,
        actions: rest.length ? [] : first.options.map(({ label }) => label),
        answerInApp: true,
      },
    },
  };
}

export async function deliverToHyperneo(
  row: HyperneoSessionRow,
  message: string,
  context: WorkCallContext,
  deps: HyperneoAdapterDeps,
  deliveryMode?: MailboxDeliveryMode
): Promise<Result<WorkDelivery>> {
  const inputId = context.idempotencyKey ?? crypto.randomUUID();
  const outcome = await deps.handoff(
    row.id,
    row.toolProfile === 'desktop' ? message : withReplyLine(message, context.from),
    context.from,
    inputId,
    deliveryMode,
    !!context.idempotencyKey
  );
  if (outcome.kind === 'rejected') return reject('not_delivered', outcome.reason);
  return {
    ok: true,
    value: {
      delivered: deliveryMode !== 'defer' && !hyperneoSessionBusy(row),
      ...(deliveryMode === 'defer' ? { queuedSubmissionId: outcome.id } : {}),
      receipt: { executionId: row.id, inputId },
    },
  };
}

export function selectStartFolder(request: StartRequest, deps: HyperneoAdapterDeps): Gate<string> {
  const admitted = workStartPreparation.admit(request.preparation, !!deps.prepareExecution);
  if ('reason' in admitted) return admitted;
  return selectLocalStartFolder(request, deps, 'Start new work in a project folder or a Space.');
}

type HyperneoStartRequest = StartRequest & { provider?: string };

export async function createHyperneoSession(
  folder: string,
  request: HyperneoStartRequest,
  deps: HyperneoAdapterDeps,
  context?: WorkCallContext
): Promise<Gate<string>> {
  const identity = request.preparation
    ? {
        sessionId: crypto.randomUUID(),
        projectPath: resolve(
          await gitWorktreeProject(
            (await new WorktreeManager().detectGitSupport(folder)).gitRoot ?? folder
          )
        ),
      }
    : undefined;
  const prepared = request.preparation
    ? await deps.prepareExecution!(request.preparation, {
        directory: folder,
        destination: join(
          (deps.worktreeBaseDir ?? getWorktreeBaseDir)(identity!.projectPath),
          identity!.sessionId
        ),
      })
    : null;
  if (prepared && !prepared.ok) return { reason: prepared };
  let sessionId: string | undefined;
  let exposedWorkFolder = false;
  try {
    if (prepared && workerSandboxOn(request.preparation?.sandbox))
      await installClaudeNativeWrites(prepared.value.directory, [folder], true);
    exposedWorkFolder = true;
    sessionId = await deps.sessions.create(
      prepared?.value.directory ?? folder,
      request.title,
      request.model,
      request.provider,
      request.effort,
      prepared ? true : request.inPlace,
      identity,
      context?.caller.source === 'internal' ? context.caller.workerTemplate : undefined,
      request.permissionMode as HyperneoPermissionMode | undefined,
      request.exclusiveWorkspace
    );
  } catch (error) {
    if (error instanceof ExclusiveWorkspaceError)
      return { reason: reject('invalid_place', error.message) };
    if (error instanceof ClaudeSettingsPolicyError)
      return { reason: reject('preparation_failed', error.message) };
    if (
      ((request.model !== undefined || request.provider !== undefined) &&
        error instanceof ModelUnavailableError) ||
      error instanceof DesktopModelsExhaustedError
    )
      return { reason: reject('unsupported_model', error.message) };
    throw error;
  } finally {
    if (!exposedWorkFolder && prepared) {
      await prepared.value.release();
      await releaseWorkerSandbox(prepared.value.directory);
    }
  }
  if (readHyperneoSession(deps.db(), sessionId)?.status === 'pending_worktree_choice') {
    await deps.sessions.chooseWorktree(sessionId);
  }
  deps.sessions.announce(sessionId);
  return { value: sessionId };
}

async function requireHyperneoStartConfiguration(
  request: StartRequest,
  deps: HyperneoAdapterDeps
): Promise<Gate<HyperneoStartRequest>> {
  const thinking = parseThinking(request.effort);
  if (request.effort !== undefined && !thinking)
    return { reason: reject('unsupported_effort', `Unknown HyperNeo effort ${request.effort}.`) };
  const configured = thinking === undefined ? request : { ...request, effort: thinking };
  if (request.model === undefined) return { value: configured };
  try {
    const model = await deps.sessions.resolveModel(request.model, request.provider);
    return model
      ? { value: { ...configured, model: model.id, provider: model.provider } }
      : { reason: reject('unsupported_model', `No available model matches ${request.model}.`) };
  } catch (error) {
    if (error instanceof ModelUnavailableError)
      return { reason: reject('unsupported_model', error.message) };
    throw error;
  }
}

function confirmHyperneoStart(
  sessionId: string,
  request: StartRequest,
  deps: HyperneoAdapterDeps,
  { caller }: WorkCallContext
): Gate<{ sessionId: string; model: string | null; effort: string | null }> {
  const model = deps.sessions.model(sessionId);
  const effort = parseThinking(deps.sessions.effort?.(sessionId)) ?? null;
  const selectedModel =
    request.model !== undefined &&
    caller.source === 'internal' &&
    caller.workerTemplate === DESKTOP_WORKER_TEMPLATE_KEY
      ? deps.sessions.desktopStartModel?.(sessionId)
      : undefined;
  const confirmed = workStartConfiguration.confirm(
    { ...request, model: selectedModel ?? request.model, effort: parseThinking(request.effort) },
    {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }
  );
  return confirmed.ok
    ? { value: { sessionId, model, effort } }
    : {
        reason: reject(
          confirmed.reason,
          `${confirmed.detail} Session ${sessionId} was created without its first message.`
        ),
      };
}

export async function openHyperneoWork(
  confirmed: { sessionId: string; model: string | null; effort?: string | null },
  request: StartRequest,
  context: WorkCallContext,
  deps: HyperneoAdapterDeps
): Promise<Result<WorkStarted>> {
  const { sessionId, model, effort } = confirmed;
  const desktop =
    context.caller.source === 'internal' &&
    context.caller.workerTemplate === DESKTOP_WORKER_TEMPLATE_KEY;
  const message =
    request.provenance && !desktop
      ? withWorkerProvenance(request.message, {
          model,
          effort: effort ?? null,
          harness: 'hyperneo',
        })
      : request.message;
  const inputId = crypto.randomUUID();
  const outcome = await deps.handoff(
    sessionId,
    desktop ? message : withReplyLine(message, context.from),
    context.from,
    inputId
  );
  if (outcome.kind === 'rejected') {
    return reject(
      'not_delivered',
      `Session ${sessionId} started without its message: ${outcome.reason}`
    );
  }
  const row = readHyperneoSession(deps.db(), sessionId);
  if (!row) return reject('not_found', `Session ${sessionId} is gone.`);
  const work = toWork(row, deps.machine);
  return {
    ok: true,
    value: {
      ...work,
      ...(request.exclusiveWorkspace
        ? workExecutionLocation(row.directory ?? undefined, deps.machine)
        : {}),
      ...(work.status === 'done' ? { status: 'queued' as const } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}),
      receipt: { executionId: sessionId, inputId },
    },
  };
}

export async function stopHyperneoWork(
  row: HyperneoSessionRow,
  deps: HyperneoAdapterDeps
): Promise<Result<{ stopped: boolean }>> {
  if (row.processing === 'interrupted_by_restart')
    return { ok: true, value: { stopped: await deps.sessions.dropRestartResume(row.id) } };
  return {
    ok: true,
    value: { stopped: hyperneoSessionBusy(row) && (await deps.sessions.interrupt(row.id)) },
  };
}

const runHyperneoStart = (superpipe({})('hyperneo-start-work') as PipelineAPI)
  .input(['request', 'context', 'deps'])
  .pipe(
    (request: StartRequest, deps: HyperneoAdapterDeps, { caller }: WorkCallContext) =>
      caller.source === 'internal' && caller.workerTemplate === DESKTOP_WORKER_TEMPLATE_KEY
        ? { value: request }
        : requireHyperneoStartConfiguration(request, deps),
    ['request', 'deps', 'context'],
    'result:outcome'
  )
  .pipe((request: StartRequest) => request, 'outcome', 'configured')
  .pipe(selectStartFolder, ['configured', 'deps'], 'result:outcome')
  .pipe(createHyperneoSession, ['outcome', 'configured', 'deps', 'context'], 'result:outcome')
  .pipe(confirmHyperneoStart, ['outcome', 'configured', 'deps', 'context'], 'result:outcome')
  .pipe(openHyperneoWork, ['outcome', 'configured', 'context', 'deps'], 'outcome')
  .endAsync('outcome') as (
  request: StartRequest,
  context: WorkCallContext,
  deps: HyperneoAdapterDeps
) => Promise<Result<WorkStarted>>;

const runHyperneoStop = (superpipe({})('hyperneo-stop-work') as PipelineAPI)
  .input(['ref', 'deps'])
  .pipe(requireHyperneoSession, ['ref', 'deps'], 'result:outcome')
  .pipe(stopHyperneoWork, ['outcome', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  deps: HyperneoAdapterDeps
) => Promise<Result<{ stopped: boolean }>>;

export async function withHyperneoInputEvidence(
  outcome: Result<WorkDetail>,
  row: HyperneoSessionRow,
  deps: HyperneoAdapterDeps,
  receipt: WorkDelivery['receipt']
): Promise<Result<WorkDetail>> {
  return outcome.ok && receipt
    ? {
        ok: true,
        value: {
          ...outcome.value,
          inputEvidence: await readHyperneoTodoEvidence(deps.db(), row.id, receipt),
        },
      }
    : outcome;
}

const runHyperneoStatus = (superpipe({})('hyperneo-work-status') as PipelineAPI)
  .input(['ref', 'deps', 'since', 'receipt'])
  .pipe(requireHyperneoSession, ['ref', 'deps'], 'result:outcome')
  .pipe((row: HyperneoSessionRow) => row, 'outcome', 'row')
  .pipe(describeHyperneoWork, ['row', 'deps', 'since'], 'outcome')
  .pipe(withHyperneoPendingQuestion, ['outcome', 'row'], 'outcome')
  .pipe(withHyperneoInputEvidence, ['outcome', 'row', 'deps', 'receipt'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  deps: HyperneoAdapterDeps,
  since?: number,
  receipt?: WorkDelivery['receipt']
) => Promise<Result<WorkDetail>>;

const runHyperneoSend = (superpipe({})('hyperneo-send-work') as PipelineAPI)
  .input(['ref', 'message', 'context', 'deps', 'deliveryMode'])
  .pipe(requireHyperneoSession, ['ref', 'deps'], 'result:outcome')
  .pipe(requireOpenHyperneoSession, 'outcome', 'result:outcome')
  .pipe(deliverToHyperneo, ['outcome', 'message', 'context', 'deps', 'deliveryMode'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  message: string,
  context: WorkCallContext,
  deps: HyperneoAdapterDeps,
  deliveryMode?: MailboxDeliveryMode
) => Promise<Result<WorkDelivery>>;

const runHyperneoSteer = (superpipe({})('hyperneo-steer-work') as PipelineAPI)
  .input(['ref', 'message', 'context', 'deps'])
  .pipe(requireHyperneoSession, ['ref', 'deps'], 'result:outcome')
  .pipe(requireOpenHyperneoSession, 'outcome', 'result:outcome')
  .pipe(requireRunningHyperneoTurn, 'outcome', 'result:outcome')
  .pipe(deliverToHyperneo, ['outcome', 'message', 'context', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  message: string,
  context: WorkCallContext,
  deps: HyperneoAdapterDeps
) => Promise<Result<WorkDelivery>>;

const runHyperneoWithdraw = (superpipe({})('hyperneo-withdraw-work') as PipelineAPI)
  .input(['ref', 'queuedSubmissionId', 'context', 'deps'])
  .pipe(requireHyperneoSession, ['ref', 'deps'], 'result:outcome')
  .pipe(
    (row: HyperneoSessionRow, id: string, context: WorkCallContext, deps: HyperneoAdapterDeps) =>
      deps.sessions.withdraw!(row.id, id, context.from),
    ['outcome', 'queuedSubmissionId', 'context', 'deps'],
    'outcome'
  )
  .endAsync('outcome') as (
  ref: WorkRef,
  queuedSubmissionId: string,
  context: WorkCallContext,
  deps: HyperneoAdapterDeps
) => Promise<Result<WorkWithdrawal>>;

const runHyperneoRename = (superpipe({})('hyperneo-rename-work') as PipelineAPI)
  .input(['ref', 'title', 'context', 'deps'])
  .pipe(requireHyperneoSession, ['ref', 'deps'], 'result:outcome')
  .pipe(requireOpenHyperneoSession, 'outcome', 'result:outcome')
  .pipe(
    (
      _row: HyperneoSessionRow,
      ref: WorkRef,
      title: string,
      context: WorkCallContext,
      deps: HyperneoAdapterDeps
    ) => deps.sessions.rename!(ref, title, context),
    ['outcome', 'ref', 'title', 'context', 'deps'],
    'outcome'
  )
  .endAsync('outcome') as (
  ref: WorkRef,
  title: string,
  context: WorkCallContext,
  deps: HyperneoAdapterDeps
) => ReturnType<NonNullable<WorkAdapter['rename']>>;

export function createHyperneoAdapter(deps: HyperneoAdapterDeps): WorkAdapter {
  return {
    id: 'hyperneo',
    identity: { configurable: true },
    usageSource: {
      source: 'claude',
      sessionIds: (ids) => gatewayFor(deps.db()).call(usageLedgerReads, 'sdkSessionIds', ids),
    },
    supportsStartPreparation: !!deps.prepareExecution,
    permissionModes: HYPERNEO_PERMISSION_MODES,
    capabilities: [
      'find',
      'start',
      'send',
      'steer',
      'turns',
      'queue',
      'status',
      'stop',
      ...(deps.sessions.withdraw ? ['withdraw' as const] : []),
      ...(deps.sessions.rename ? ['rename' as const] : []),
      ...(deps.sessions.compact ? ['compact' as const] : []),
      ...(deps.sessions.archive ? ['archive' as const] : []),
      ...(deps.sessions.unarchive ? ['unarchive' as const] : []),
    ],
    steerBehavior: 'best_effort',
    find: async (query) =>
      runHyperneoFind(
        query,
        deps,
        query.text && !query.spaceId ? await deps.searchChats(query.text) : []
      ),
    sessions: async () => readHyperneoSessions(deps.db(), true).map(hyperneoSessionFact),
    rename: deps.sessions.rename
      ? (ref, title, context) => runHyperneoRename(ref, title, context, deps)
      : undefined,
    resolveStartConfiguration: async (request) => {
      const result = await requireHyperneoStartConfiguration(request, deps);
      if ('reason' in result) return result.reason;
      if (request.model === undefined) {
        const model = await deps.sessions.resolveDefaultModel?.();
        return model
          ? { ok: true, value: { ...result.value, model: model.id, provider: model.provider } }
          : null;
      }
      return { ok: true, value: result.value };
    },
    start: (request, context) => runHyperneoStart(request, context, deps),
    turns: async (ref, cursor, limit) => ({
      ok: true,
      value: { turns: await deps.readTurnFacts(ref.id, cursor, limit) },
    }),
    send: (ref, message, context) => runHyperneoSend(ref, message, context, deps),
    steer: (ref, message, context) => runHyperneoSteer(ref, message, context, deps),
    queue: (ref, message, context) => runHyperneoSend(ref, message, context, deps, 'defer'),
    withdraw: deps.sessions.withdraw
      ? (ref, id, context) => runHyperneoWithdraw(ref, id, context, deps)
      : undefined,
    status: async (ref, since, receipt) => runHyperneoStatus(ref, deps, since, receipt),
    stop: async (ref) => runHyperneoStop(ref, deps),
    compact: deps.sessions.compact,
    unarchive: deps.sessions.unarchive,
    cacheUntil: async (ref) =>
      hyperneoCacheUntil(readWorkerLastTurn(deps.db(), ref.id), deps.sessions.provider?.(ref.id)),
    archive: async (ref, admit) => {
      const check = () => {
        const found = requireHyperneoSession(ref, deps);
        if ('reason' in found) return found.reason;
        return ['running', 'queued', 'needs_you'].includes(
          hyperneoWorkStatus(found.value.status, found.value.processing)
        )
          ? reject('busy', 'The HyperNeo session still has a live turn.')
          : admit();
      };
      const refused = check();
      if (refused) return refused;
      return (
        deps.sessions.archive?.(ref, check) ?? reject('unsupported', 'Archive is unavailable.')
      );
    },
  };
}
