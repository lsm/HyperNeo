import { cleanupOwnedWorktree, type WorktreeProtection } from './work-placement.ts';
import {
  ClaudeDesktopRecordSchema,
  type ClaudeDesktopRecord,
} from '../../storage/claude-desktop-read.ts';
import {
  createClaudeDesktopPromptReader,
  type ClaudeDesktopPrompt,
} from '../../storage/claude-desktop-prompts.ts';
import { workerWorkEnvironment, workerWorkLocationsBrief } from '../work-locations.ts';
import { releaseWorkerSandbox, workerSandboxOn } from './worker-sandbox.ts';
import { createHash } from 'node:crypto';
import { workerRoot } from '../data-dir.ts';
import {
  allowClaudeWorktreeEdits,
  ClaudeSettingsPolicyError,
  installClaudeNativeWrites,
  prepareClaudeWorkEnvironment,
  readClaudeWorkerSandbox,
} from './claude-native-writes.ts';
import { Logger } from '../logger.ts';
import { collectDescendantPids, listProcesses } from '../process-watchdog.ts';
import { readClaudeSenderMode, claudeReceiverClass } from './claude-receiver-mode.ts';
import { recordOfAnotherLogin } from './claude-login.ts';
import { CLAUDE_TURN_INPUT, driveClaudeTurn } from './claude-worker-turn.ts';
import { runLagPhase } from '../event-loop-activity.ts';
import { workStartPreparation, type WorkExecutionPreparer } from './start-preparation.ts';
import type { createClaudeDesktopModsDriver } from './claude-desktop-mods-driver.ts';
import {
  CLAUDE_DESKTOP_PREPARE,
  CLAUDE_DESKTOP_RELAY,
  CLAUDE_DESKTOP_WAKE_REQUEST,
  fillPrompt,
} from '@hyperneo/prompts';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { NEO_WORKER_PERMISSION_MODES } from '@hyperneo/shared/types/settings';
import type { SpawnFn } from '../runtime-spawn/index.ts';
import { restartReservation } from '../system/restart-reservation.ts';
import type { WorkChatMatch } from '../../storage/work-chat-search.ts';
import { skipSpaceQuery } from './hyperneo-adapter.ts';
import { withChatEvidence } from './places.ts';
import type {
  FindQuery,
  PlaceGroup,
  Rejected,
  Result,
  StartRequest,
  WorkAdapter,
  WorkCallContext,
  WorkDelivery,
  WorkArchived,
  WorkUnarchived,
  WorkDetail,
  WorkStarted,
  WorkExchangeEntry,
  WorkInput,
  WorkTurnQuestion,
  WorkRef,
  WorkStatus,
  WorkSummary,
  WorkWithdrawal,
  ArchiveAdmission,
  ArchiveInputCheck,
} from './types.ts';
import { REMOTE_CONTROL_ON } from './types.ts';
import { selectLocalStartFolder } from './start-folder.ts';
import { workExecutionLocation } from './execution-location.ts';
import { reject } from './work-operations.ts';
import { shareInFlight } from './share-in-flight.ts';
import {
  boundExchange,
  exchangeEntry,
  recentWorkInputs,
  TURN_REPLIES,
  turnReplies,
  turnReply,
  type WorkExchange,
  withExchange,
  workEntryTime,
  workInput,
} from './work-messages.ts';
import { matchChatsBy } from './match-chats.ts';
import {
  claudeModelArgs,
  claudeResumeChoice,
  observeClaudeIdentity,
  withClaudeIdentity,
  type ClaudeRuntimeIdentity,
} from './claude-runtime-identity.ts';
import { readClaudeTurnFacts } from './claude-turn-facts.ts';
import {
  readOlderTranscriptInput,
  readTailLines,
  transcriptHumanInputSince,
} from './transcript-tail.ts';
import { trackClaudeTools, type ClaudePendingTools } from './claude-helper-permissions.ts';
import {
  claudeNativePrompt,
  claudePromptUnconfirmed,
  claudeTurnQuestion,
} from './claude-turn-question.ts';
import { claudeInboxText, type ClaudeInboxSubmission } from './claude-inbox.ts';
import { planWorkPlacement, type GitCheckout } from './work-placement.ts';
import { usageLimitReset, type DriverLimitRecorder, type DriverLimitText } from './driver-limit.ts';
import {
  claudeDeliverySessions,
  idleDesktopSpare,
  raiseClaudeAppPrompts,
  readClaudeSessionOwner,
  readDesktopSpares,
  requireClaudePeerOwner,
  type ClaudeRegisteredPrompt,
  type ClaudeSessionIdentity,
  type ClaudeSessionOwner,
} from './claude-session-owner.ts';

const SESSIONS_PER_PLACE = 20;
const LIVE_TIMEOUT_MS = 90_000;
const LIVE_REUSE_MS = 5_000;
const LIVE_STALE_MAX_MS = 15 * 60_000;
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const BOOTSTRAP_TIMEOUT_MS = 120_000;
const RELAY_TIMEOUT_MS = 120_000;
const DELIVERY_POLL_MS = 2_000;
const DELIVERY_POLLS = 15;
const TRANSCRIPT_POLL_MS = 250;
const TRANSCRIPT_POLLS = (DELIVERY_POLLS * DELIVERY_POLL_MS) / TRANSCRIPT_POLL_MS;
const OPEN_WAIT_MS = 60_000;
const OPEN_POLL_MS = 2_000;

const DESKTOP_UI_UNCONFIRMED = {
  state: 'ui-unconfirmed' as const,
  detail:
    'No supported live Desktop render/read acknowledgment is available. The transcript can advance while the Desktop view remains stale; registration, links and Remote Control do not confirm rendering or reading.',
};

const LiveSessionSchema = z.object({
  sessionId: z.string(),
  pid: z.number().int().positive().optional(),
  status: z.string(),
  name: z
    .string()
    .nullish()
    .transform((name) => name ?? undefined),
  waitingFor: z
    .string()
    .nullish()
    .transform((waitingFor) => waitingFor?.slice(0, 200) || undefined),
});

type ClaudeTranscriptLocation = Pick<ClaudeDesktopRecord, 'cliSessionId' | 'cwd' | 'originCwd'>;
export interface ClaudeLiveSession {
  sessionId: string;
  pid?: number;
  owner?: ClaudeSessionOwner;
  hostSessionId?: string;
  spare?: true;
  status: string;
  name?: string;
  waitingFor?: string;
  prompt?: ClaudeRegisteredPrompt;
  startedAt?: number;
}

export interface ClaudeDesktopAdapterDeps {
  language?: () => 'en' | 'zh-Hans';
  readInput?: WorkAdapter['readInput'];
  mods?: NonNullable<ReturnType<typeof createClaudeDesktopModsDriver>>['ready'];
  admitInbox?: (context: WorkCallContext) => Gate<string>;
  sendInbox?: (
    sessionId: string,
    message: string,
    context: WorkCallContext,
    fromMode: ClaudeInboxSubmission['fromMode']
  ) => Promise<Result<WorkDelivery>>;
  prepareExecution?: WorkExecutionPreparer;
  sessionsDir: string;
  readRecords?: (sessionsDir: string) => Promise<ClaudeDesktopRecord[]>;
  projectsDir: string;
  machine: string;
  liveSessions: () => Promise<readonly ClaudeLiveSession[]>;
  liveSessionsListed?: () => Promise<readonly ClaudeLiveSession[]>;
  liveSessionsCurrent?: () => Promise<readonly ClaudeLiveSession[]>;
  runningLink?: (session: ClaudeSessionIdentity) => Promise<string | undefined>;
  startSession?: (
    cliSessionId: string,
    policy?: 'running-starter-only'
  ) => Promise<{ value: readonly ClaudeLiveSession[] } | { reason: Rejected }>;
  spawn: SpawnFn;
  folderExists: (folder: string) => boolean;
  makeFolder: (folder: string) => void;
  homeDir: string;
  helperDir: string;
  createsHelpers?: boolean;
  gitCheckout: (folder: string) => Promise<GitCheckout | null>;
  newId: () => string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  searchChats?: (text: string) => Promise<readonly WorkChatMatch[]>;
  permissionMode?: () => string;
  archiveInApp?: (
    target: { sessionId: string; title: string },
    checkInput?: ArchiveInputCheck
  ) => Promise<Result<unknown>>;
  unarchiveInApp?: (target: { sessionId: string; title: string }) => Promise<Result<unknown>>;
  trustedWorker?: (sessionId: string) => Promise<boolean>;
  startedIdentity?: (sessionId: string) => Promise<{ model?: string; effort?: string } | null>;
  processCap?: number;
  slotWorkers?: () => Promise<readonly { id: string; released: boolean; named: boolean }[]>;
  helperBlocked?: (id: string, detail: string, since: number) => Promise<void>;
  remoteControlChanged?: (id: string, state: RemoteControlState) => void;
  usageLimited?: DriverLimitRecorder;
}

type Gate<Value> = { value: Value } | { reason: Rejected };

async function listDir(dir: string, strict = false, allowMissing = false): Promise<string[]> {
  return readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (strict && !(allowMissing && error.code === 'ENOENT')) throw error;
    return [];
  });
}

export type { ClaudeDesktopRecord };
export type ClaudeRecordCache = Map<string, { modifiedAt: number; records: ClaudeDesktopRecord[] }>;
const log = new Logger('claude-desktop');
const STARTED_KEY = 'started:';

async function readRecord(
  path: string,
  cache: ClaudeRecordCache,
  strict: boolean
): Promise<ClaudeDesktopRecord[]> {
  try {
    const modifiedAt = (await stat(path)).mtimeMs;
    const cached = cache.get(path);
    if (!strict && cached?.modifiedAt === modifiedAt) return cached.records;
    const record = ClaudeDesktopRecordSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    if (strict && !record.success) throw record.error;
    const records: ClaudeDesktopRecord[] = record.success
      ? [{ ...record.data, desktopRegistered: true }]
      : [];
    cache.set(path, { modifiedAt, records });
    return records;
  } catch (error) {
    cache.delete(path);
    if (strict) throw error;
    return [];
  }
}

async function listClaudeScopes(sessionsDir: string, strict = false): Promise<string[]> {
  const accounts = await listDir(sessionsDir, strict, true);
  const scopes = await Promise.all(
    accounts.map(async (account) =>
      (await listDir(join(sessionsDir, account), strict)).map((scope) =>
        join(sessionsDir, account, scope)
      )
    )
  );
  return scopes.flat();
}

async function readClaudeDesktopRecord(
  { id }: Pick<WorkRef, 'id'>,
  { sessionsDir }: Pick<ClaudeDesktopAdapterDeps, 'sessionsDir'>,
  cache: ClaudeRecordCache
): Promise<ClaudeDesktopRecord[]> {
  const scopes = /^local_[\w-]+$/.test(id) ? await listClaudeScopes(sessionsDir) : [];
  const found = await Promise.all(
    scopes.map((scope) => readRecord(join(scope, `${id}.json`), cache, false))
  );
  return withStartedRecords(found.flat(), cache);
}

export async function readClaudeDesktopRecords(
  sessionsDir: string,
  cache: ClaudeRecordCache,
  strict = false
): Promise<ClaudeDesktopRecord[]> {
  const scopes = await listClaudeScopes(sessionsDir, strict);
  const files = (
    await Promise.all(
      scopes.map(async (scope) =>
        (
          await listDir(scope, strict)
        )
          .filter((name) => name.startsWith('local_') && name.endsWith('.json'))
          .map((name) => join(scope, name))
      )
    )
  ).flat();
  const present = new Set(files);
  for (const path of cache.keys())
    if (!present.has(path) && !path.startsWith(STARTED_KEY)) cache.delete(path);
  return withStartedRecords(
    (await Promise.all(files.map((path) => readRecord(path, cache, strict)))).flat(),
    cache
  );
}

export function withStartedRecords(
  records: ClaudeDesktopRecord[],
  cache: ClaudeRecordCache
): ClaudeDesktopRecord[] {
  const registered = new Set(records.map((record) => record.sessionId));
  const started = [...cache].flatMap(([key, entry]) => {
    if (!key.startsWith(STARTED_KEY)) return [];
    if (!registered.has(key.slice(STARTED_KEY.length))) return entry.records;
    cache.delete(key);
    return [];
  });
  return [...records, ...started];
}

async function listClaudeAgents(spawn: SpawnFn): Promise<unknown[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = spawn(['claude', 'agents', '--json'], { stdout: 'pipe', stderr: 'ignore' });
    timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {}
    }, LIVE_TIMEOUT_MS);
    const [output, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) throw new Error(`claude agents --json exited with ${code}.`);
    const listed = z.array(z.unknown()).safeParse(JSON.parse(output));
    if (!listed.success) throw new Error('claude agents --json answered in an unknown shape.');
    return listed.data;
  } finally {
    clearTimeout(timer);
  }
}

type ClaudePromptReader = () => Promise<readonly ClaudeDesktopPrompt[]>;

async function readClaudeFacts(
  spawn: SpawnFn,
  registrationsDir: string,
  readPrompts: ClaudePromptReader
) {
  const [listed, spares, prompts] = await Promise.all([
    listClaudeAgents(spawn),
    readDesktopSpares(spawn, registrationsDir),
    readPrompts(),
  ]);
  return { listed, spares, prompts };
}

function joinClaudeSpares(listed: unknown[], spares: unknown[]): ClaudeLiveSession[] {
  const parse = (entries: unknown[]) =>
    entries.flatMap((entry) => {
      const live = LiveSessionSchema.safeParse(entry);
      return live.success ? [live.data] : [];
    });
  const sessions = parse(listed);
  const pids = new Set(sessions.map((session) => session.pid));
  return [...parse(spares).filter((session) => !pids.has(session.pid)), ...sessions];
}

const readClaudeOwners = (sessions: ClaudeLiveSession[], registrationsDir: string) =>
  Promise.all(
    sessions.map(async (live) => ({
      ...live,
      ...(await readClaudeSessionOwner(live, registrationsDir)),
    }))
  );

const checkLiveClaudeSessions = (superpipe({})('claude-live-sessions') as PipelineAPI)
  .input(['spawn', 'registrationsDir', 'readPrompts'])
  .pipe(
    readClaudeFacts,
    ['spawn', 'registrationsDir', 'readPrompts'],
    ['listed', 'spares', 'prompts']
  )
  .pipe(joinClaudeSpares, ['listed', 'spares'], 'found')
  .pipe(readClaudeOwners, ['found', 'registrationsDir'], 'owned')
  .pipe(raiseClaudeAppPrompts, ['owned', 'prompts'], 'sessions')
  .endAsync('sessions') as (
  spawn: SpawnFn,
  registrationsDir: string,
  readPrompts: ClaudePromptReader
) => Promise<ClaudeLiveSession[]>;

export const readLiveClaudeSessions = (
  spawn: SpawnFn,
  registrationsDir = join(homedir(), '.claude', 'sessions'),
  readPrompts: ClaudePromptReader = async () => []
) => checkLiveClaudeSessions(spawn, registrationsDir, readPrompts);

export function claudeDesktopWorkStatus(
  record: ClaudeDesktopRecord,
  live: ReadonlyMap<string, string>
): WorkStatus {
  if (record.isArchived) return 'stopped';
  const status = record.cliSessionId ? live.get(record.cliSessionId) : undefined;
  if (status === 'busy') return 'running';
  return status === 'waiting' ? 'needs_you' : 'done';
}

function folderOf(record: ClaudeDesktopRecord): string | undefined {
  return record.originCwd ?? record.cwd;
}

export function claudeRemoteLink(record: ClaudeDesktopRecord): string | undefined {
  const bridge =
    record.remoteControlUserEnabled === false ? undefined : record.bridgeSessionIds?.at(-1);
  return bridge && /^session_[A-Za-z0-9]+$/.test(bridge)
    ? `https://claude.ai/code/${bridge}`
    : undefined;
}

export const remoteControlKeptOn = (record: ClaudeDesktopRecord): boolean =>
  record.remoteControlUserEnabled === true && !!claudeRemoteLink(record);

function toClaudeWork(
  record: ClaudeDesktopRecord,
  live: ReadonlyMap<string, string>,
  machine: string
): WorkSummary {
  const folder = folderOf(record);
  const remoteLink = claudeRemoteLink(record);
  return {
    ref: { adapter: 'claude-desktop', id: record.sessionId },
    desktopUI: DESKTOP_UI_UNCONFIRMED,
    title: record.title,
    place: folder
      ? { machine, folder, name: basename(folder) || folder }
      : { machine, name: 'Chats' },
    status: claudeDesktopWorkStatus(record, live),
    ...(record.isArchived ? { archived: true } : {}),
    lastActivityAt: record.lastActivityAt,
    ...(record.desktopRegistered
      ? {
          link: `claude://claude.ai/epitaxy/${record.sessionId}`,
          ...(record.permissionMode
            ? {
                permissionMode: record.permissionMode,
                watchHint: `Desktop permission mode: ${record.permissionMode}. Native tool approvals may be required.`,
              }
            : {}),
        }
      : {
          watchHint:
            'Watch this Claude Code session via Neo with work.status using this work ref. It is not registered in Claude Desktop yet.',
        }),
    ...(remoteLink ? { remoteLink } : {}),
    ...(record.desktopRegistered ? { remoteControl: !!remoteLink } : {}),
  };
}

export function matchClaudeSessions(
  chats: readonly WorkChatMatch[]
): ReadonlyMap<string, WorkChatMatch> {
  return matchChatsBy(chats, (chat) => (chat.kind === 'claude' ? chat.sessionId : null));
}

export function buildClaudeDesktopGroups(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  query: FindQuery,
  deps: Pick<ClaudeDesktopAdapterDeps, 'machine'>,
  matched: ReadonlyMap<string, WorkChatMatch> = new Map()
): PlaceGroup[] {
  const hit = (record: ClaudeDesktopRecord) =>
    record.cliSessionId ? matched.get(record.cliSessionId) : undefined;
  const text = query.text?.toLowerCase();
  const live = new Map(liveSessions.map((session) => [session.sessionId, session.status]));
  const folders = [...new Set(records.flatMap((record) => folderOf(record) ?? []))];
  return folders
    .filter((folder) => !query.folder || folder === query.folder)
    .flatMap((folder) => {
      const name = basename(folder) || folder;
      const inFolder = records
        .filter((record) => folderOf(record) === folder)
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
      const placeMatches = !text || `${name} ${folder}`.toLowerCase().includes(text);
      const place = { machine: deps.machine, folder, name };
      const work: WorkSummary[] = inFolder
        .filter((record) => query.includeClosed || !record.isArchived)
        .filter(
          (record) =>
            placeMatches || !!hit(record) || record.title.toLowerCase().includes(text ?? '')
        )
        .map((record) =>
          withChatEvidence(
            {
              ...toClaudeWork(record, live, deps.machine),
              ...workExecutionLocation(record.cwd, deps.machine),
            },
            hit(record)
          )
        )
        .sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
        .slice(0, query.all ? undefined : SESSIONS_PER_PLACE);
      if (!placeMatches && work.length === 0) return [];
      return [
        {
          place,
          lastActivityAt: inFolder[0]?.lastActivityAt ?? 0,
          openCount: inFolder.filter((record) => !record.isArchived).length,
          archivedCount: inFolder.filter((record) => record.isArchived).length,
          adapters: ['claude-desktop'],
          work,
        },
      ];
    });
}

export function loadClaudeDesktopRecords(
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache,
  strict?: boolean
): Promise<ClaudeDesktopRecord[]> {
  return runLagPhase('scanner:claude_desktop', () =>
    readClaudeDesktopRecords(deps.sessionsDir, cache, strict)
  );
}

export async function loadLiveClaudeSessions(
  deps: ClaudeDesktopAdapterDeps,
  records: readonly ClaudeDesktopRecord[]
): Promise<readonly ClaudeLiveSession[]> {
  if (!records.some((record) => !record.isArchived)) return [];
  return deps.liveSessions().catch((): readonly ClaudeLiveSession[] => []);
}

export async function probeLiveClaudeSessions(
  deps: Pick<ClaudeDesktopAdapterDeps, 'liveSessions'>
): Promise<Gate<readonly ClaudeLiveSession[]>> {
  try {
    return { value: await deps.liveSessions() };
  } catch (error) {
    return {
      reason: reject(
        'not_delivered',
        `Could not inspect live Claude sessions: ${error instanceof Error ? error.message : String(error)}`
      ),
    };
  }
}

export function reuseLiveSessions(
  read: () => Promise<readonly ClaudeLiveSession[]>,
  now: () => number,
  freshForMs = LIVE_REUSE_MS,
  staleForMs = LIVE_STALE_MAX_MS
): {
  listed: () => Promise<readonly ClaudeLiveSession[]>;
  fresh: () => Promise<readonly ClaudeLiveSession[]>;
  current: () => Promise<readonly ClaudeLiveSession[]>;
} {
  let good: { at: number; sessions: readonly ClaudeLiveSession[] } | null = null;
  let pending: Promise<readonly ClaudeLiveSession[]> | null = null;
  const refresh = () => {
    const sessions = read().finally(() => {
      if (pending === sessions) pending = null;
    });
    pending = sessions;
    void sessions
      .then((listed) => {
        good = { at: now(), sessions: listed };
      })
      .catch(() => {});
    return sessions;
  };
  return {
    listed: () => {
      if (good && now() - good.at < staleForMs) {
        if (now() - good.at >= freshForMs) pending ??= refresh();
        return Promise.resolve(good.sessions);
      }
      pending ??= refresh();
      return pending;
    },
    fresh: async () => {
      pending ??= refresh();
      try {
        return await pending;
      } catch (error) {
        if (good && now() - good.at < staleForMs) return good.sessions;
        throw error;
      }
    },
    current: () => (pending ??= refresh()),
  };
}

export type LiveSessionReaders = ReturnType<typeof reuseLiveSessions>;

const sharedLiveReads = new WeakMap<SpawnFn, LiveSessionReaders>();

export function sharedLiveSessions(spawn: SpawnFn): LiveSessionReaders {
  let shared = sharedLiveReads.get(spawn);
  if (!shared) {
    const readPrompts = createClaudeDesktopPromptReader(
      join(homedir(), 'Library', 'Logs', 'Claude')
    );
    shared = reuseLiveSessions(
      () => readLiveClaudeSessions(spawn, undefined, readPrompts),
      Date.now
    );
    sharedLiveReads.set(spawn, shared);
  }
  return shared;
}

type LoadRecords = (query: FindQuery) => Promise<ClaudeDesktopRecord[]>;

const runClaudeDesktopFind = (superpipe({})('claude-desktop-find-work') as PipelineAPI)
  .input(['query', 'deps', 'load', 'chats'])
  .pipe(skipSpaceQuery, 'query', 'result:groups')
  .pipe((load: LoadRecords, query: FindQuery) => load(query), ['load', 'query'], 'records')
  .pipe(loadLiveClaudeSessions, ['deps', 'records'], 'liveSessions')
  .pipe(matchClaudeSessions, 'chats', 'matched')
  .pipe(buildClaudeDesktopGroups, ['records', 'liveSessions', 'query', 'deps', 'matched'], 'groups')
  .endAsync('groups') as (
  query: FindQuery,
  deps: ClaudeDesktopAdapterDeps,
  load: LoadRecords,
  chats: readonly WorkChatMatch[]
) => Promise<PlaceGroup[]>;

export function claudeTranscriptPath(
  projectsDir: string,
  record: ClaudeTranscriptLocation
): string | null {
  const cwd = record.cwd ?? record.originCwd;
  if (!cwd || !record.cliSessionId) return null;
  return join(projectsDir, cwd.replace(/[/.]/g, '-'), `${record.cliSessionId}.jsonl`);
}

export function assistantText(line: string): string | null {
  try {
    const entry = JSON.parse(line) as { type?: unknown; message?: { content?: unknown } };
    if (entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) return null;
    const texts = entry.message.content.flatMap((part: { type?: unknown; text?: unknown }) =>
      part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []
    );
    return texts.at(-1)?.trim() || null;
  } catch {
    return null;
  }
}

export interface ClaudeTranscriptState extends ClaudeRuntimeIdentity {
  turnEnds?: WorkDetail['turnEnds'];
  reply: string | null;
  replyAt?: number;
  inputs: WorkInput[];
  humanInputSince?: boolean;
  lastAt: number;
  exchange?: WorkExchange;
  question?: WorkTurnQuestion;
  limit?: DriverLimitText;
  turn?: ClaudeLastTurn;
  pendingTools?: { name: string; input?: unknown }[];
}

type ClaudeLastTurn = { startedAt: number; unfinishedAt?: number; app?: true };

export interface ClaudeTranscriptEntry {
  uuid?: unknown;
  type?: unknown;
  sessionId?: unknown;
  permissionMode?: unknown;
  isSidechain?: unknown;
  isCompactSummary?: unknown;
  timestamp?: unknown;
  isMeta?: unknown;
  entrypoint?: unknown;
  turnOrigin?: unknown;
  origin?: unknown;
  attachment?: unknown;
  effort?: unknown;
  perTurnEffort?: unknown;
  message?: { content?: unknown; model?: unknown; stop_reason?: unknown };
  isApiErrorMessage?: unknown;
  error?: unknown;
  operation?: unknown;
  content?: unknown;
}

function queuedPeerText(entry: ClaudeTranscriptEntry): string | null {
  const attachment = entry.attachment as
    | { type?: unknown; origin?: { kind?: unknown; body?: unknown } }
    | undefined;
  if (entry.type !== 'attachment' || attachment?.type !== 'queued_command') return null;
  if (attachment.origin?.kind !== 'peer') return null;
  return typeof attachment.origin.body === 'string' ? attachment.origin.body : null;
}

export function claudeInputText(entry: ClaudeTranscriptEntry): string | null {
  if (entry.type === 'attachment') return queuedPeerText(entry);
  if (entry.isCompactSummary === true) return null;
  if (entry.type !== 'user' || (entry.isMeta && !entry.turnOrigin && !entry.origin)) return null;
  const body = (entry.origin as { body?: unknown } | undefined)?.body;
  if (typeof body === 'string') return body;
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  if (content.some((part: { type?: unknown }) => part?.type === 'tool_result')) return null;
  return content
    .flatMap((part: { type?: unknown; text?: unknown }) =>
      part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []
    )
    .join('\n');
}

function claudeHumanInput(entry: ClaudeTranscriptEntry): boolean {
  if (entry.type !== 'user' || entry.isSidechain || entry.isCompactSummary) return false;
  const origin = (entry.origin as { kind?: unknown } | undefined)?.kind;
  if (entry.turnOrigin && entry.turnOrigin !== 'human' && entry.turnOrigin !== 'user') return false;
  if (entry.origin) return origin === 'human';
  const content = entry.message?.content;
  return (
    !entry.isMeta &&
    entry.entrypoint !== 'sdk-cli' &&
    (typeof content === 'string'
      ? !content
          .replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, '')
          .startsWith('<cross-session-message ')
      : Array.isArray(content) && !content.some((part) => part?.type === 'tool_result'))
  );
}

export const CLAUDE_INTERRUPTED = '[Request interrupted by user';

function claudeLastTurn(
  turn: ClaudeLastTurn | undefined,
  entry: ClaudeTranscriptEntry,
  at: number | undefined
): ClaudeLastTurn | undefined {
  if (entry.isSidechain === true || entry.isCompactSummary === true) return turn;
  if (entry.type === 'queue-operation')
    return turn &&
      entry.operation === 'enqueue' &&
      String(entry.content).startsWith('<task-notification>')
      ? { ...turn, unfinishedAt: at }
      : turn;
  if (entry.type !== 'assistant' && entry.type !== 'user') return turn;
  const text = claudeInputText(entry);
  if (entry.type === 'user') {
    if (text === null && turn?.unfinishedAt === undefined) return turn;
    if (text?.startsWith(CLAUDE_INTERRUPTED)) return undefined;
    if (text && /^<(local-)?command-/.test(text)) return turn;
  }
  const app = entry.entrypoint === 'claude-desktop';
  if ((!app && entry.entrypoint !== 'sdk-cli') || at === undefined) return undefined;
  return {
    startedAt: text === null ? (turn?.startedAt ?? at) : at,
    unfinishedAt: claudeTurnEnded(entry) ? undefined : at,
    ...(app ? { app: true as const } : {}),
  };
}

export function claudeTranscriptState(
  lines: readonly string[],
  since?: number,
  truncated = false
): ClaudeTranscriptState {
  const turnEnds: NonNullable<WorkDetail['turnEnds']> = [];
  const inputs: WorkInput[] = [];
  const exchange: WorkExchangeEntry[] = [];
  let turn: string[] = [];
  let ended = true;
  let fresh = false;
  let replyAt: number | undefined;
  let lastAt = 0;
  let earliest: number | undefined;
  let startedAt: number | undefined;
  let identity: ClaudeRuntimeIdentity = {};
  let limit: DriverLimitText | undefined;
  let lastTurn: ClaudeLastTurn | undefined;
  const tools: ClaudePendingTools = new Map();
  for (const line of lines) {
    let entry: ClaudeTranscriptEntry | null;
    try {
      entry = JSON.parse(line) as ClaudeTranscriptEntry | null;
    } catch {
      continue;
    }
    if (!entry) continue;
    trackClaudeTools(tools, entry);
    const at = workEntryTime(entry.timestamp);
    identity = observeClaudeIdentity(entry, at) ?? identity;
    if (at !== undefined) lastAt = Math.max(lastAt, at);
    earliest ??= at;
    lastTurn = claudeLastTurn(lastTurn, entry, at);
    if (entry.type === 'user' && entry.isSidechain !== true && ended) startedAt = at;
    const said = assistantText(line);
    if (said && entry.isSidechain !== true) {
      turn = fresh ? [said] : [...turn, said];
      fresh = false;
      replyAt = at;
    }
    if (
      entry.type === 'assistant' &&
      entry.isSidechain !== true &&
      claudeTurnEnded(entry) &&
      at !== undefined &&
      at > (since ?? -Infinity)
    ) {
      const content = entry.message?.content;
      turnEnds.push({
        id: typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : String(at),
        at,
        startedAt,
        message: Array.isArray(content)
          ? content
              .flatMap((part: { type?: unknown; text?: unknown }) =>
                part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []
              )
              .join('\n')
          : '',
      });
      startedAt = undefined;
    }
    if (entry.type === 'assistant' && entry.isSidechain !== true) ended = claudeTurnEnded(entry);
    if (entry.type === 'assistant' && entry.isSidechain !== true && ended)
      limit =
        entry.isApiErrorMessage === true && entry.error === 'rate_limit' && said && at !== undefined
          ? { text: said, at }
          : undefined;
    const text = claudeInputText(entry);
    if (text !== null && ended) fresh = true;
    const input =
      text === null
        ? null
        : workInput(
            at,
            text,
            claudeHumanInput(entry),
            typeof entry.uuid === 'string' ? entry.uuid : undefined
          );
    if (input) inputs.push(input);
    const next =
      since === undefined
        ? null
        : said
          ? exchangeEntry(at, 'agent', said, since)
          : text !== null
            ? exchangeEntry(at, 'user', text, since)
            : null;
    if (next) exchange.push(next);
  }
  const reply = turnReply(turn);
  const question = claudeTurnQuestion(lines);
  return {
    ...identity,
    ...(turnEnds.length ? { turnEnds } : {}),
    ...(question ? { question } : {}),
    ...(limit ? { limit } : {}),
    ...(lastTurn ? { turn: lastTurn } : {}),
    ...(tools.size ? { pendingTools: [...tools.values()] } : {}),
    reply,
    ...(reply !== null && replyAt !== undefined ? { replyAt } : {}),
    inputs: recentWorkInputs(inputs, since),
    ...(since !== undefined
      ? {
          humanInputSince: transcriptHumanInputSince(
            lines,
            truncated,
            since,
            parseClaudeEntry,
            claudeHumanInput
          ),
        }
      : {}),
    lastAt,
    ...(since !== undefined
      ? {
          exchange: boundExchange(
            exchange,
            truncated && (earliest === undefined || earliest > since)
          ),
        }
      : {}),
  };
}

export function requireClaudeRecord(
  ref: WorkRef,
  records: readonly ClaudeDesktopRecord[]
): Gate<ClaudeDesktopRecord> {
  const record = records.find((candidate) => candidate.sessionId === ref.id);
  return record
    ? { value: record }
    : { reason: reject('not_found', `No Claude Code Desktop session ${ref.id}.`) };
}

export async function readClaudeTranscript(
  record: ClaudeTranscriptLocation,
  deps: Pick<ClaudeDesktopAdapterDeps, 'projectsDir'>,
  since?: number
): Promise<ClaudeTranscriptState | null> {
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  if (!path) return null;
  try {
    const { lines, truncated } = await readTailLines(path, TRANSCRIPT_TAIL_BYTES);
    const state = claudeTranscriptState(lines, since, truncated);
    if (since !== undefined && truncated && state.humanInputSince === undefined)
      state.humanInputSince = await readOlderTranscriptInput(
        path,
        since,
        parseClaudeEntry,
        claudeHumanInput
      );
    return state;
  } catch {
    return null;
  }
}

export function requireClaudeLiveStatus(
  record: ClaudeDesktopRecord,
  probe: Gate<readonly ClaudeLiveSession[]>
): Gate<readonly ClaudeLiveSession[]> {
  if ('reason' in probe) return record.isArchived ? { value: [] } : probe;
  const unconfirmed =
    !record.isArchived &&
    claudePromptUnconfirmed(
      probe.value.findLast((session) => session.sessionId === record.cliSessionId)
    );
  return unconfirmed ? { reason: unconfirmed } : probe;
}

export function describeClaudeSession(
  record: ClaudeDesktopRecord,
  liveSessions: readonly ClaudeLiveSession[],
  transcript: ClaudeTranscriptState | null,
  deps: Pick<ClaudeDesktopAdapterDeps, 'machine'>
): Result<WorkDetail> {
  const live = new Map(liveSessions.map((session) => [session.sessionId, session.status]));
  const session = liveSessions.findLast((row) => row.sessionId === record.cliSessionId);
  const summary = toClaudeWork(record, live, deps.machine);
  const prompt =
    summary.status === 'needs_you' && session
      ? claudeNativePrompt(session, transcript?.pendingTools)
      : null;
  const toolText = session?.prompt?.tool ? prompt?.text.slice(0, 200) : undefined;
  const waitingFor = session?.status === 'waiting' ? (toolText ?? session.waitingFor) : undefined;
  const work = {
    ...summary,
    ...workExecutionLocation(record.cwd, deps.machine),
    ...(waitingFor ? { waitingFor } : {}),
    ...(prompt ? { turnQuestion: prompt } : {}),
  };
  if (!transcript) return { ok: true, value: { ...work, ...claudeSessionLinks(record) } };
  const question = work.status === 'done' && transcript.question;
  return {
    ok: true,
    value: {
      ...work,
      ...(question
        ? {
            status: 'needs_you' as const,
            waitingFor: question.text.slice(0, 200),
            turnQuestion: question,
          }
        : {}),
      ...withClaudeIdentity(transcript),
      lastActivityAt: Math.max(work.lastActivityAt, transcript.lastAt),
      ...(transcript.turnEnds?.length ? { turnEnds: transcript.turnEnds } : {}),
      ...(transcript.reply ? { lastReply: transcript.reply } : {}),
      ...(transcript.reply && transcript.replyAt !== undefined
        ? { lastReplyAt: transcript.replyAt }
        : {}),
      recentInputs: transcript.inputs,
      ...(transcript.humanInputSince !== undefined
        ? { humanInputSince: transcript.humanInputSince }
        : {}),
      ...withExchange(transcript.exchange),
      ...claudeSessionLinks(record),
    },
  };
}

export function claudeSessionLinks(
  record: Pick<ClaudeDesktopRecord, 'prs' | 'branch' | 'writtenBranches'>
): {
  linkedPrs?: { url: string; dismissed?: true; own?: true }[];
  linkedPrsWindow?: true;
  branches?: string[];
} {
  const branches = [
    ...new Set([
      ...(record.writtenBranches ?? []).map((entry) => entry.split('\u0000').at(-1) ?? ''),
      ...(record.branch ? [record.branch] : []),
    ]),
  ].filter(Boolean);
  return {
    ...(record.prs
      ? {
          linkedPrs: record.prs.map((pr) => ({
            url: pr.url,
            ...(pr.dismissed ? { dismissed: true as const } : {}),
            ...(pr.own ? { own: true as const } : {}),
          })),
          linkedPrsWindow: true as const,
        }
      : {}),
    ...(branches.length ? { branches } : {}),
  };
}

export async function recordTranscriptLimit(
  transcript: ClaudeTranscriptState | null,
  deps: { usageLimited?: DriverLimitRecorder }
): Promise<boolean> {
  if (!transcript?.limit || !deps.usageLimited) return false;
  await deps.usageLimited(transcript.limit);
  return true;
}

export function claudeTurnCut(
  turn: ClaudeLastTurn | undefined,
  session: ClaudeLiveSession | undefined,
  daemonStartedAt: number
): number | undefined {
  const at = turn?.unfinishedAt;
  if (!turn || !at) return undefined;
  const restarted = turn.app
    ? !session || (session.startedAt ?? 0) > at
    : turn.startedAt < daemonStartedAt;
  return restarted ? at : undefined;
}

export function withClaudeTurnCut(
  outcome: Result<WorkDetail>,
  transcript: ClaudeTranscriptState | null,
  record: ClaudeDesktopRecord,
  liveSessions: readonly ClaudeLiveSession[],
  daemonStartedAt = performance.timeOrigin
): Result<WorkDetail> {
  if (!outcome.ok || outcome.value.status !== 'done') return outcome;
  const session = liveSessions.findLast((live) => live.sessionId === record.cliSessionId);
  const at = claudeTurnCut(transcript?.turn, session, daemonStartedAt);
  return at ? { ok: true, value: { ...outcome.value, turnCutAt: at } } : outcome;
}

const runClaudeDesktopStatus = (superpipe({})('claude-desktop-work-status') as PipelineAPI)
  .input(['ref', 'deps', 'cache', 'since', 'receipt'])
  .pipe(readClaudeDesktopRecord, ['ref', 'deps', 'cache'], 'records')
  .pipe(requireClaudeRecord, ['ref', 'records'], 'result:outcome')
  .pipe((record: ClaudeDesktopRecord) => record, 'outcome', 'record')
  .pipe(probeLiveClaudeSessions, 'deps', 'probe')
  .pipe(requireClaudeLiveStatus, ['record', 'probe'], 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'liveSessions')
  .pipe(readClaudeTranscript, ['record', 'deps', 'since'], 'transcript')
  .pipe(recordTranscriptLimit, ['transcript', 'deps'], 'limitRecorded')
  .pipe(readClaudeInputEvidence, ['record', 'deps', 'receipt'], 'evidence')
  .pipe(describeClaudeSession, ['record', 'liveSessions', 'transcript', 'deps'], 'outcome')
  .pipe(withClaudeInputEvidence, ['outcome', 'evidence'], 'outcome')
  .pipe(withClaudeTurnCut, ['outcome', 'transcript', 'record', 'liveSessions'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache,
  since: number | undefined,
  receipt: ClaudeReceipt | undefined
) => Promise<Result<WorkDetail>>;

export function requireOpenClaudeRecord(
  record: ClaudeDesktopRecord
): Gate<ClaudeDesktopRecord & { cliSessionId: string }> {
  if (record.isArchived) return { reason: reject('not_open', `${record.title} is archived.`) };
  const { cliSessionId } = record;
  return cliSessionId
    ? { value: { ...record, cliSessionId } }
    : { reason: reject('not_open', `${record.title} has no Claude Code session yet.`) };
}

export function claudeRelayPrompt(name: string, message: string): string {
  return fillPrompt(CLAUDE_DESKTOP_RELAY, { name: JSON.stringify(name), message });
}

type ClaudeReceipt = NonNullable<WorkDelivery['receipt']>;
type ClaudeInputEvidence = NonNullable<WorkDetail['inputEvidence']>;

const messageOpening = (message: string) =>
  JSON.stringify(Array.from(message.trim().split('\n')[0]).slice(0, 200).join('')).slice(1, -1);

function parseClaudeEntry(line: string): (ClaudeTranscriptEntry & { uuid?: unknown }) | null {
  try {
    const entry = JSON.parse(line) as (ClaudeTranscriptEntry & { uuid?: unknown }) | null;
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

type ClaudeConfirmed = { inputId: string | null; at: number | undefined };

export function claudeDirectInput(
  lines: readonly string[],
  inputId: string,
  message: string
): ClaudeConfirmed | undefined {
  const opening = messageOpening(claudeInboxText(message));
  const entry = lines
    .map((line) => ({ line, entry: parseClaudeEntry(line) }))
    .find(
      ({ line, entry }) =>
        entry?.uuid === inputId || (entry?.type === 'queue-operation' && line.includes(opening))
    )?.entry;
  return entry ? { inputId, at: workEntryTime(entry.timestamp) } : undefined;
}

export function claudeTurnInput(
  lines: readonly string[],
  message: string
): ClaudeConfirmed | undefined {
  const opening = messageOpening(message);
  const entry = lines
    .filter((line) => line.includes(opening))
    .map(parseClaudeEntry)
    .find((candidate) => candidate?.type === 'user' && typeof candidate.uuid === 'string');
  return entry ? { inputId: entry.uuid as string, at: workEntryTime(entry.timestamp) } : undefined;
}

export function claudeRelayedInput(
  lines: readonly string[],
  message: string
): ClaudeConfirmed | undefined {
  const opening = messageOpening(message);
  const hits = lines
    .filter((line) => line.includes('cross-session-message') && line.includes(opening))
    .map(parseClaudeEntry);
  const input = hits.find((entry) => typeof entry?.uuid === 'string' && entry.uuid);
  const queued = hits.find((entry) => entry?.type === 'queue-operation');
  const found = input ?? queued;
  return found
    ? {
        inputId: input ? (input.uuid as string) : null,
        at: workEntryTime(found.timestamp),
      }
    : undefined;
}

export function claudeTurnEnded(entry: ClaudeTranscriptEntry): boolean {
  const stop = entry.message?.stop_reason;
  return typeof stop === 'string' && stop !== 'tool_use';
}

export function claudePeerMessageId(entry: ClaudeTranscriptEntry): string | undefined {
  const origin = (
    entry.type === 'attachment'
      ? (entry.attachment as { origin?: unknown } | undefined)?.origin
      : entry.origin
  ) as { kind?: unknown; msg_id?: unknown } | undefined;
  return origin?.kind === 'peer' && typeof origin.msg_id === 'string' ? origin.msg_id : undefined;
}

export const CLAUDE_START_INPUT = 'session-start';

function claudeReceiptStart(lines: readonly string[], receipt: ClaudeReceipt): number {
  return lines.findIndex((line) => {
    const entry = parseClaudeEntry(line);
    if (receipt.inputId === CLAUDE_START_INPUT)
      return !!entry && !entry.isSidechain && claudeInputText(entry) !== null;
    return (
      entry?.uuid === receipt.inputId ||
      (!!entry && claudeInputText(entry) !== null && claudePeerMessageId(entry) === receipt.inputId)
    );
  });
}

export function claudeReceiptTurn(
  lines: readonly string[],
  receipt: ClaudeReceipt | undefined,
  cliSessionId: string,
  answered?: (rows: readonly ClaudeTranscriptEntry[]) => boolean
): ClaudeTranscriptEntry[] | undefined {
  if (!receipt || receipt.executionId !== cliSessionId) return [];
  const start = claudeReceiptStart(lines, receipt);
  if (start < 0) return undefined;
  const input = parseClaudeEntry(lines[start]);
  if (!input || input.isSidechain || claudeInputText(input) === null) return [];
  const rows: ClaudeTranscriptEntry[] = [];
  const window = lines.slice(start + 1).filter((line) => line.trim());
  for (const [index, line] of window.entries()) {
    const entry = parseClaudeEntry(line);
    if (!entry) return index === window.length - 1 ? undefined : [];
    if (entry.isSidechain === true || entry.type === 'attachment') continue;
    if (claudeInputText(entry) !== null) return rows;
    const content = entry.message?.content;
    if (
      entry.type === 'assistant' &&
      Array.isArray(content) &&
      content.length > 0 &&
      content.every((block) => block?.type === 'thinking' || block?.type === 'redacted_thinking')
    )
      continue;
    rows.push(entry);
    if ((entry.type === 'assistant' && claudeTurnEnded(entry)) || answered?.(rows)) return rows;
  }
  return undefined;
}

export function claudeInputEvidence(
  lines: readonly string[],
  receipt: ClaudeReceipt,
  cliSessionId: string | null | undefined
): ClaudeInputEvidence {
  const unavailable: ClaudeInputEvidence = { receipt, state: 'unavailable' };
  if (receipt.executionId !== cliSessionId) return unavailable;
  const start = claudeReceiptStart(lines, receipt);
  const input = start < 0 ? null : parseClaudeEntry(lines[start]);
  const text = input ? claudeInputText(input) : null;
  const first =
    input && text !== null
      ? exchangeEntry(workEntryTime(input.timestamp), 'user', text || '[Non-text input]', -Infinity)
      : null;
  if (!first) return unavailable;
  const replies: WorkExchangeEntry[] = [];
  const window = lines.slice(start + 1).filter((line) => line.trim());
  let ended = false;
  let completed = false;
  for (const [index, line] of window.entries()) {
    const entry = parseClaudeEntry(line);
    if (!entry) {
      if (index === window.length - 1) break;
      return unavailable;
    }
    if (entry.isSidechain === true || entry.type === 'attachment') continue;
    if (claudeInputText(entry) !== null) {
      ended = true;
      break;
    }
    if (entry.type === 'assistant') {
      ended = claudeTurnEnded(entry);
      completed = ended;
    }
    const said = assistantText(line);
    const reply = said
      ? exchangeEntry(workEntryTime(entry.timestamp), 'agent', said, -Infinity)
      : null;
    if (reply) replies.push(reply);
  }
  if (!ended) return { receipt, state: 'pending', transcriptState: 'accepted' };
  return {
    receipt,
    state: 'observed',
    transcriptState: completed ? 'completed' : 'accepted',
    exchange: [first, ...turnReplies(replies)],
    exchangeCut: replies.length > TURN_REPLIES,
  };
}

export async function readClaudeInputEvidence(
  record: ClaudeTranscriptLocation,
  deps: Pick<ClaudeDesktopAdapterDeps, 'projectsDir'>,
  receipt: ClaudeReceipt | undefined
): Promise<ClaudeInputEvidence | null> {
  if (!receipt) return null;
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  if (!path) return { receipt, state: 'unavailable' };
  try {
    const pending = /^desktop-pending:(\d+):([a-f0-9]{64})$/.exec(receipt.inputId);
    if (pending && receipt.executionId === record.cliSessionId) {
      const lines = await readLinesAfter(path, Number(pending[1]), true);
      const input = lines.map(parseClaudeEntry).find((entry) => {
        const text = entry?.type === 'user' ? claudeInputText(entry) : null;
        return (
          typeof entry?.uuid === 'string' && !!text && claudeNativeFingerprint(text) === pending[2]
        );
      });
      if (!input) return { receipt, state: 'pending' };
      const evidence = claudeInputEvidence(
        lines,
        { ...receipt, inputId: input.uuid as string },
        record.cliSessionId
      );
      return { ...evidence, receipt };
    }
    const lines =
      receipt.inputId === CLAUDE_START_INPUT
        ? (await readFile(path, 'utf8')).split('\n')
        : (await readTailLines(path, TRANSCRIPT_TAIL_BYTES)).lines;
    return claudeInputEvidence(lines, receipt, record.cliSessionId);
  } catch {
    return { receipt, state: 'unavailable' };
  }
}

export function withClaudeInputEvidence(
  outcome: Result<WorkDetail>,
  evidence: ClaudeInputEvidence | null
): Result<WorkDetail> {
  return outcome.ok && evidence
    ? { ok: true, value: { ...outcome.value, inputEvidence: evidence } }
    : outcome;
}

const CLAUDE_LOGIN_FAILURE =
  /OAuth session expired|Failed to authenticate|not logged in|Please run \/login|Invalid API key/i;

export function claudeCliFailure(
  output: { stdout?: string; stderr?: string },
  fallback: string,
  now = Date.now()
): Rejected {
  const text = [output.stderr, output.stdout]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join('\n');
  if (CLAUDE_LOGIN_FAILURE.test(text)) {
    const said = text.split('\n').find((line) => CLAUDE_LOGIN_FAILURE.test(line)) ?? text;
    return reject(
      'claude_cli_login_expired',
      `The claude CLI on this Mac is not logged in (${said.trim()}). Run \`claude auth login\`, then try again.`
    );
  }
  const retryAt = usageLimitReset(text, now);
  if (retryAt !== null) return { ...reject('usage_limited', text), retryAt };
  return reject('not_delivered', text || fallback);
}

export async function locateClaudeTranscript(
  projectsDir: string,
  record: ClaudeTranscriptLocation
): Promise<string | null> {
  const known = claudeTranscriptPath(projectsDir, record);
  if (!record.cliSessionId || (await transcriptSize(known))) return known;
  for (const folder of await listDir(projectsDir)) {
    const candidate = join(projectsDir, folder, `${record.cliSessionId}.jsonl`);
    if (await transcriptSize(candidate)) return candidate;
  }
  return known;
}

async function transcriptSize(path: string | null): Promise<number> {
  if (!path) return 0;
  return stat(path).then(
    (info) => info.size,
    () => 0
  );
}

async function readLinesAfter(
  path: string | null,
  offset: number,
  tail = false
): Promise<string[]> {
  if (!path) return [];
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.min(tail ? Math.max(offset, size - TRANSCRIPT_TAIL_BYTES) : offset, size);
    const buffer = Buffer.alloc(Math.min(size - start, TRANSCRIPT_TAIL_BYTES));
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    return start > offset ? lines.slice(1) : lines;
  } finally {
    await handle.close();
  }
}

async function awaitClaudeInput<T>(
  read: () => Promise<readonly string[]>,
  match: (lines: readonly string[]) => T | undefined,
  deps: Pick<ClaudeDesktopAdapterDeps, 'sleep'>
): Promise<T | undefined> {
  for (let poll = 1; ; poll++) {
    const found = match(await read().catch(() => []));
    if (found !== undefined || poll >= TRANSCRIPT_POLLS) return found;
    await deps.sleep(TRANSCRIPT_POLL_MS);
  }
}

export async function awaitClaudeReceiptTurn(
  record: ClaudeTranscriptLocation & { cliSessionId: string },
  receipt: ClaudeReceipt | undefined,
  deps: Pick<ClaudeDesktopAdapterDeps, 'projectsDir' | 'sleep'>,
  answered?: (rows: readonly ClaudeTranscriptEntry[]) => boolean
): Promise<ClaudeTranscriptEntry[]> {
  if (!receipt || receipt.executionId !== record.cliSessionId) return [];
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  if (!path) return [];
  const rows = await awaitClaudeInput(
    async () => (await readTailLines(path, TRANSCRIPT_TAIL_BYTES)).lines,
    (lines) => claudeReceiptTurn(lines, receipt, record.cliSessionId, answered),
    deps
  );
  return rows ?? [];
}

async function relayClaudeMessage(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  liveSessions: readonly ClaudeLiveSession[],
  message: string,
  path: string | null,
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<ClaudeConfirmed>> {
  const name = liveSessions.find((session) => session.sessionId === record.cliSessionId)?.name;
  if (!name || liveSessions.filter((session) => session.name === name).length > 1)
    return reject('not_delivered', `${record.title} has no unique name to relay a message to.`);
  const before = await transcriptSize(path);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = deps.spawn(
      [
        'claude',
        '-p',
        '--model',
        'haiku',
        '--max-turns',
        '4',
        '--permission-mode',
        record.permissionMode ?? 'default',
        '--tools',
        'SendMessage ListAgents',
        '--allowedTools',
        'SendMessage ListAgents',
        '-n',
        'HyperNeo relay',
        claudeRelayPrompt(name, message),
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    timer = setTimeout(() => proc.kill('SIGKILL'), RELAY_TIMEOUT_MS);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0)
      return claudeCliFailure({ stdout, stderr }, `The relay exited with ${code}.`, deps.now());
    const confirmed = await awaitClaudeInput(
      () => readLinesAfter(path, before),
      (lines) => claudeRelayedInput(lines, message),
      deps
    );
    return confirmed
      ? { ok: true, value: confirmed }
      : reject('not_delivered', 'the relayed message did not appear either');
  } catch (error) {
    return reject('not_delivered', error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}

export function claudeNativeFingerprint(text: string): string | null {
  const native =
    /<cross-session-message from="([^"]+)"[^>]*>\n([\s\S]*)\n<\/cross-session-message>$/.exec(text);
  return native ? nativeInputFingerprint(native[1], native[2]) : null;
}

function nativeInputFingerprint(helperSessionId: string, message: string): string {
  return createHash('sha256')
    .update(JSON.stringify([helperSessionId, message]))
    .digest('hex');
}

export async function relayNativeDesktopMessage(
  target: ClaudeDesktopRecord & { cliSessionId: string },
  helper: ClaudeDesktopRecord & { cliSessionId: string },
  liveSessions: readonly ClaudeLiveSession[],
  message: string,
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<WorkDelivery>> {
  const path = await locateClaudeTranscript(deps.projectsDir, target);
  const before = await transcriptSize(path);
  const relayed = await relayClaudeMessage(
    helper,
    liveSessions,
    fillPrompt(CLAUDE_DESKTOP_WAKE_REQUEST, {
      request: JSON.stringify({ session_id: target.sessionId, message }),
    }),
    await locateClaudeTranscript(deps.projectsDir, helper),
    deps
  );
  if (!relayed.ok) return relayed;
  const confirmed = await awaitClaudeInput(
    () => readLinesAfter(path, before),
    (lines) => claudeNativeInput(lines, helper.sessionId, message),
    deps
  );
  return confirmed
    ? {
        ok: true,
        value: {
          delivered: true,
          receipt: { executionId: target.cliSessionId, inputId: confirmed.inputId! },
          confirmedAt: confirmed.at ?? deps.now(),
        },
      }
    : {
        ok: true,
        value: {
          delivered: false,
          unconfirmed: true,
          receipt: {
            executionId: target.cliSessionId,
            inputId: `desktop-pending:${before}:${nativeInputFingerprint(helper.sessionId, message)}`,
          },
        },
      };
}

export function claudeNativeInput(
  lines: readonly string[],
  helperSessionId: string,
  message: string
): ClaudeConfirmed | undefined {
  for (const line of lines) {
    const entry = parseClaudeEntry(line);
    if (entry?.type !== 'user' || typeof entry.uuid !== 'string') continue;
    const content = entry.message?.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .flatMap((block) =>
                block && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
              )
              .join('\n')
          : '';
    if (
      text.includes(`<cross-session-message from="${helperSessionId}"`) &&
      text.endsWith(`>\n${message}\n</cross-session-message>`)
    )
      return { inputId: entry.uuid, at: workEntryTime(entry.timestamp) };
  }
  return undefined;
}

async function readCurrentDesktopReceiver(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  deps: ClaudeDesktopAdapterDeps
) {
  return (await readClaudeDesktopRecords(deps.sessionsDir, new Map())).find(
    (candidate) =>
      candidate.sessionId === record.sessionId && candidate.cliSessionId === record.cliSessionId
  );
}

export async function readClaudeTranscriptMode(path: string | null, sessionId: string) {
  if (!path) return null;
  const tail = await readTailLines(path, TRANSCRIPT_TAIL_BYTES).catch(() => null);
  const stated = tail?.lines
    .map(parseClaudeEntry)
    .findLast(
      (entry) =>
        entry?.permissionMode !== undefined &&
        entry.sessionId === sessionId &&
        !entry.isSidechain &&
        !entry.isCompactSummary &&
        !entry.isMeta
    );
  const mode = stated?.permissionMode;
  return typeof mode === 'string' && 'value' in claudeReceiverClass(mode) ? mode : null;
}

async function sendOwnedClaudeMessage(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  liveSessions: readonly ClaudeLiveSession[],
  message: string,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Result<WorkDelivery>> {
  const desktop = liveSessions.some(
    (session) => session.sessionId === record.cliSessionId && session.owner === 'desktop'
  );
  if (!desktop && !deps.sendInbox)
    return reject('unsupported', 'The direct Claude inbox transport is unavailable.');
  if (!desktop && !context)
    return reject('unsupported', 'The Claude inbox requires a session reply destination.');
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  const before = await transcriptSize(path);
  const receiver = desktop ? await readCurrentDesktopReceiver(record, deps) : record;
  const desktopMode = claudeReceiverClass(receiver?.permissionMode);
  const fromMode = desktop
    ? 'value' in desktopMode
      ? desktopMode.value
      : desktopMode.reason
    : await readClaudeSenderMode(record.cliSessionId, liveSessions, () =>
        readClaudeTranscriptMode(path, record.cliSessionId)
      );
  if (typeof fromMode !== 'string') return fromMode;
  const direct =
    deps.sendInbox && context && receiver
      ? await deps
          .sendInbox(record.cliSessionId, message, context, fromMode)
          .catch((error: unknown) =>
            reject('not_delivered', error instanceof Error ? error.message : String(error))
          )
      : reject('unsupported', 'No direct inbox with a session reply destination.');
  const receipt = direct.ok ? direct.value.receipt : undefined;
  const confirmed =
    receipt &&
    (await awaitClaudeInput(
      () => readLinesAfter(path, before),
      (lines) => claudeDirectInput(lines, receipt.inputId, message),
      deps
    ));
  if (confirmed)
    return {
      ok: true,
      value: { delivered: true, receipt, confirmedAt: confirmed.at ?? deps.now() },
    };
  if (receipt && !desktop)
    return { ok: true, value: { delivered: false, unconfirmed: true, receipt } };
  const current = desktop ? await readCurrentDesktopReceiver(record, deps) : record;
  if (!current)
    return reject(
      'not_delivered',
      `${record.title}: receiver mode unknown; current Desktop metadata is unavailable, so no relay was sent.`
    );
  const receiverMode =
    (desktop ? await readClaudeTranscriptMode(path, record.cliSessionId) : null) ??
    current.permissionMode ??
    'default';
  const relayRecord = desktop
    ? {
        ...record,
        permissionMode: receiverMode === 'bypassPermissions' ? 'bypassPermissions' : 'auto',
      }
    : record;
  const relayed = await relayClaudeMessage(relayRecord, liveSessions, message, path, deps);
  if (relayed.ok)
    return {
      ok: true,
      value: {
        delivered: true,
        ...(relayed.value.inputId
          ? { receipt: { executionId: record.cliSessionId, inputId: relayed.value.inputId } }
          : {}),
        confirmedAt: relayed.value.at ?? deps.now(),
      },
    };
  if (relayed.reason === 'usage_limited') return relayed;
  return reject(
    relayed.reason === 'claude_cli_login_expired' ? relayed.reason : 'not_delivered',
    `${record.title} did not receive the message${desktop ? ` (receiver mode: ${receiverMode})` : ''}: the direct inbox message failed (${direct.ok ? (receipt ? 'not confirmed in receiver transcript' : 'no receipt') : direct.detail}); the relay failed: ${relayed.detail}`
  );
}

const TRANSCRIPT_HEAD_BYTES = 512 * 1024;
const HEADLESS_PERMISSION_MODES = new Set(['bypassPermissions', 'auto']);

export function claudeHeadlessStartMode(lines: readonly string[]): string | null {
  for (const line of lines) {
    const row = (() => {
      try {
        return JSON.parse(line) as { type?: string; entrypoint?: string; permissionMode?: string };
      } catch {
        return null;
      }
    })();
    if (row?.type !== 'user') continue;
    return row.entrypoint === 'sdk-cli' &&
      row.permissionMode &&
      HEADLESS_PERMISSION_MODES.has(row.permissionMode)
      ? row.permissionMode
      : null;
  }
  return null;
}

function claudeImportedModel(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const entry = parseClaudeEntry(line);
    const model = entry && observeClaudeIdentity(entry, undefined)?.model;
    if (model) return model;
  }
  return undefined;
}

async function readHeadLines(path: string | null): Promise<string[]> {
  if (!path) return [];
  const file = await open(path, 'r').catch(() => null);
  if (!file) return [];
  try {
    const { buffer, bytesRead } = await file.read(
      Buffer.alloc(TRANSCRIPT_HEAD_BYTES),
      0,
      TRANSCRIPT_HEAD_BYTES,
      0
    );
    return buffer.subarray(0, bytesRead).toString('utf8').split('\n').slice(0, -1);
  } finally {
    await file.close();
  }
}

export async function resumeIdleClaudeSession(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  liveSessions: readonly ClaudeLiveSession[],
  message: string,
  deps: ClaudeDesktopAdapterDeps
): Promise<{ value: readonly ClaudeLiveSession[] } | { reason: Result<WorkDelivery> }> {
  const owners = (sessions: readonly ClaudeLiveSession[]) =>
    sessions.filter((session) => session.sessionId === record.cliSessionId);
  const idleSpare = (sessions: readonly ClaudeLiveSession[]) =>
    sessions.length === 1 && idleDesktopSpare(sessions[0]);
  const folder = record.cwd ?? record.originCwd ?? deps.homeDir;
  const policy = await readClaudeWorkerSandbox(folder).then(
    (value) => ({ value }),
    settingsPolicyRefusal
  );
  if ('reason' in policy) return policy;
  const initial = owners(liveSessions);
  if (initial.length && !idleSpare(initial)) return { value: liveSessions };
  const worker = await deps.trustedWorker?.(record.sessionId);
  if (initial.length && !worker) return { value: liveSessions };
  if (!deps.folderExists(folder))
    return {
      reason: reject(
        'unreachable',
        `${record.title} is not open in Claude Desktop, and its folder ${folder} no longer exists, so it cannot be reopened.`
      ),
    };
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  const head = await readHeadLines(path);
  const mode = record.desktopRegistered
    ? 'auto'
    : record.permissionMode && HEADLESS_PERMISSION_MODES.has(record.permissionMode)
      ? record.permissionMode
      : claudeHeadlessStartMode(head);
  if (!mode)
    return {
      reason: reject(
        'unreachable',
        `${record.title} is not running, and in ${record.permissionMode ?? 'default'} permission mode a headless turn cannot get tool approvals. Open it in Claude Desktop: claude://claude.ai/epitaxy/${record.sessionId}`
      ),
    };
  const settings = policy.value
    ? [
        '--settings',
        join(folder, '.claude/settings.local.json'),
        '--append-system-prompt',
        workerWorkLocationsBrief(folder),
      ]
    : worker
      ? ['--settings', JSON.stringify({ env: workerWorkEnvironment(folder) })]
      : [];
  const choice = claudeResumeChoice(
    record,
    claudeImportedModel(head),
    (await deps.startedIdentity?.(record.sessionId)) ?? null
  );
  const recheck = await probeLiveClaudeSessions({
    liveSessions: deps.liveSessionsCurrent ?? deps.liveSessions,
  });
  if ('reason' in recheck) return recheck;
  const current = owners(recheck.value);
  if (current.length && !(worker && idleSpare(current))) return recheck;
  const turn = await runClaudeTurn(
    [
      'claude',
      '-p',
      '--resume',
      record.cliSessionId,
      ...claudeModelArgs(choice),
      '--permission-mode',
      mode,
      ...settings,
      ...CLAUDE_TURN_INPUT,
    ],
    folder,
    record,
    message,
    deps,
    DELIVERY_POLLS
  );
  if (!turn.ok && turn.reason === 'usage_limited') return { reason: turn };
  if (!turn.ok && record.desktopRegistered) {
    const current = (await readClaudeDesktopRecords(deps.sessionsDir, new Map())).find(
      (candidate) => candidate.sessionId === record.sessionId
    );
    return {
      reason: reject(
        turn.reason,
        `${record.title} (receiver mode: ${current?.permissionMode ?? 'unknown'}): auto headless turn failed: ${turn.detail} Desktop warm spawn was not attempted because its process cap can refuse stopped sessions.`
      ),
    };
  }
  return {
    reason: turn.ok
      ? {
          ok: true,
          value: {
            delivered: true,
            receipt: {
              executionId: record.cliSessionId,
              inputId: turn.value.inputId ?? record.cliSessionId,
            },
            confirmedAt: turn.value.at ?? deps.now(),
          },
        }
      : turn,
  };
}

async function startInDesktop(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps
): Promise<{ value: readonly ClaudeLiveSession[] } | { reason: Rejected }> {
  const target = liveSessions.find((session) => session.sessionId === record.cliSessionId);
  if (!target?.spare) return { value: liveSessions };
  if (!idleDesktopSpare(target))
    return { reason: reject('busy', 'The Claude Desktop session is not idle.') };
  const started = await deps.startSession?.(record.cliSessionId);
  if (started && 'value' in started) return started;
  return {
    reason: reject(
      'not_delivered',
      `Claude Desktop has ${record.title} open but has not started it, and a message sent now would wait there without running. Nothing was sent. ${started ? `${started.reason.detail} ` : ''}Send again once the session is started or closed in Claude Desktop.`,
      true
    ),
  };
}

const runClaudeOwnerSend = (superpipe({})('claude-owner-send') as PipelineAPI)
  .input(['record', 'liveSessions', 'message', 'deps', 'context'])
  .pipe(
    (record: ClaudeDesktopRecord & { cliSessionId: string }) => record.cliSessionId,
    'record',
    'cliSessionId'
  )
  .pipe(resumeIdleClaudeSession, ['record', 'liveSessions', 'message', 'deps'], 'result:outcome')
  .pipe(claudeDeliverySessions, ['cliSessionId', 'outcome'], 'running')
  .pipe(requireClaudePeerOwner, ['cliSessionId', 'running'], 'result:outcome')
  .pipe(startInDesktop, ['record', 'running', 'deps'], 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'running')
  .pipe(sendOwnedClaudeMessage, ['record', 'running', 'message', 'deps', 'context'], 'outcome')
  .endAsync('outcome') as typeof sendClaudeMessage;

export function sendClaudeMessage(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  liveSessions: readonly ClaudeLiveSession[],
  message: string,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Result<WorkDelivery>> {
  return recordRefusalLimit(runClaudeOwnerSend(record, liveSessions, message, deps, context), deps);
}

export async function withRemoteControl(
  sent: Result<WorkDelivery>,
  record: ClaudeDesktopRecord,
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<WorkDelivery>> {
  if (!sent.ok) return sent;
  const fresh = (await readClaudeDesktopRecords(deps.sessionsDir, new Map())).find(
    (candidate) => candidate.sessionId === record.sessionId
  );
  return {
    ok: true,
    value: {
      ...sent.value,
      desktopUI: DESKTOP_UI_UNCONFIRMED,
      remoteControl: !!claudeRemoteLink(fresh ?? record),
    },
  };
}

const runClaudeDesktopSend = (superpipe({})('claude-desktop-send-work') as PipelineAPI)
  .input(['ref', 'message', 'deps', 'cache', 'context'])
  .pipe(loadClaudeDesktopRecords, ['deps', 'cache'], 'records')
  .pipe(requireClaudeRecord, ['ref', 'records'], 'result:outcome')
  .pipe(requireOpenClaudeRecord, 'outcome', 'result:outcome')
  .pipe((record: ClaudeDesktopRecord) => record, 'outcome', 'record')
  .pipe(probeLiveClaudeSessions, 'deps', 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'liveSessions')
  .pipe(sendClaudeMessage, ['record', 'liveSessions', 'message', 'deps', 'context'], 'outcome')
  .pipe(withRemoteControl, ['outcome', 'record', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  message: string,
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache,
  context?: WorkCallContext
) => Promise<Result<WorkDelivery>>;

type ModsAction = { kind: 'queue' | 'withdraw'; value: string } | { kind: 'stop' };
async function invokeDesktopMods(
  record: ClaudeDesktopRecord & { cliSessionId: string },
  action: ModsAction,
  context: WorkCallContext,
  deps: ClaudeDesktopAdapterDeps
) {
  const mods = await deps.mods;
  if (!mods)
    return reject(
      'unsupported',
      'The configured Desktop mods bridge is unavailable; inspect daemon logs.'
    );
  return action.kind === 'stop'
    ? mods.stop(record.cliSessionId, context)
    : action.kind === 'queue'
      ? mods.queue(record.cliSessionId, action.value, context)
      : mods.withdraw(record.cliSessionId, action.value, context);
}
const runClaudeDesktopMods = (superpipe({})('claude-desktop-mods-work') as PipelineAPI)
  .input(['ref', 'action', 'context', 'deps', 'cache'])
  .pipe(loadClaudeDesktopRecords, ['deps', 'cache'], 'records')
  .pipe(requireClaudeRecord, ['ref', 'records'], 'result:outcome')
  .pipe(requireOpenClaudeRecord, 'outcome', 'result:outcome')
  .pipe(invokeDesktopMods, ['outcome', 'action', 'context', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  action: ModsAction,
  context: WorkCallContext,
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache
) => Promise<Result<WorkDelivery | WorkWithdrawal | { stopped: boolean }>>;

export function selectClaudeStartFolder(
  request: StartRequest,
  deps: ClaudeDesktopAdapterDeps
): Gate<string> {
  const admitted = workStartPreparation.admit(request.preparation, !!deps.prepareExecution);
  if ('reason' in admitted) return admitted;
  return selectLocalStartFolder(request, deps, 'A Claude Code session needs a folder to work in.');
}

export async function runToExit(
  deps: Pick<ClaudeDesktopAdapterDeps, 'spawn'>,
  args: string[],
  cwd: string
): Promise<{ code: number; stdout: string; stderr: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = deps.spawn(args, { cwd, stdout: 'pipe', stderr: 'pipe' });
    timer = setTimeout(() => proc.kill('SIGKILL'), BOOTSTRAP_TIMEOUT_MS);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
}

export async function launchInClaudeDesktop(
  cliSessionId: string,
  cwd: string,
  deps: Pick<ClaudeDesktopAdapterDeps, 'spawn'>
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await readClaudeWorkerSandbox(cwd);
  try {
    const proc = deps.spawn(
      ['script', '-q', '/dev/null', 'claude', '--desktop', '--resume', cliSessionId],
      {
        cwd,
        stdout: 'ignore',
        stderr: 'ignore',
        detached: true,
      }
    );
    return await Promise.race([
      proc.exited.catch(() => -1),
      new Promise<number>((resolve) => {
        timer = setTimeout(async () => {
          try {
            if (proc.pid) {
              const owned = collectDescendantPids(
                await listProcesses().catch(() => []),
                new Set([proc.pid])
              );
              for (const pid of [...owned].reverse()) {
                try {
                  process.kill(pid, 'SIGKILL');
                } catch {}
              }
            }
          } finally {
            try {
              proc.kill('SIGKILL');
            } catch {}
            resolve(-1);
          }
        }, BOOTSTRAP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function importClaudeDesktopSession(
  cliSessionId: string,
  cwd: string,
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<ClaudeDesktopRecord & { cliSessionId: string }> & { handedOff?: true }> {
  const launched = await launchInClaudeDesktop(cliSessionId, cwd, deps).then(
    (value) => ({ value }),
    settingsPolicyRefusal
  );
  if ('reason' in launched) return launched.reason;
  if (launched.value !== 0)
    return reject('not_delivered', `Desktop handoff failed for local_${cliSessionId}.`);
  for (let poll = 0; poll < OPEN_WAIT_MS / OPEN_POLL_MS; poll++) {
    const record = (await readClaudeDesktopRecords(deps.sessionsDir, new Map())).find(
      (candidate) => candidate.cliSessionId === cliSessionId
    );
    if (record) return { ok: true, value: { ...record, cliSessionId } };
    await deps.sleep(OPEN_POLL_MS);
  }
  return {
    ...reject(
      'not_delivered',
      `Desktop did not register local_${cliSessionId}; no task was dispatched.`
    ),
    handedOff: true,
  };
}

function settingsPolicyRefusal(error: unknown): { reason: Rejected } {
  if (error instanceof ClaudeSettingsPolicyError)
    return { reason: reject('preparation_failed', error.message) };
  throw error;
}

export async function waitUntilLive(
  cliSessionId: string,
  deps: ClaudeDesktopAdapterDeps,
  waitMs = OPEN_WAIT_MS
): Promise<readonly ClaudeLiveSession[] | null> {
  const until = deps.now() + waitMs;
  for (;;) {
    const live = await deps.liveSessions().catch((): readonly ClaudeLiveSession[] => []);
    if (
      live.some(
        (candidate) => candidate.sessionId === cliSessionId && candidate.name && candidate.pid
      )
    ) {
      return live;
    }
    if (deps.now() >= until) return null;
    await deps.sleep(OPEN_POLL_MS);
  }
}

async function runClaudeTurn(
  args: string[],
  directory: string,
  location: ClaudeTranscriptLocation & { cliSessionId: string },
  message: string,
  deps: ClaudeDesktopAdapterDeps,
  polls: number,
  afterTurn?: () => void
): Promise<Result<ClaudeConfirmed>> {
  const before = await transcriptSize(await locateClaudeTranscript(deps.projectsDir, location));
  let exit: number | undefined;
  let confirmed = false;
  let proc: ReturnType<SpawnFn>;
  let stderr: Promise<string>;
  try {
    let remaining = restartReservation.remaining();
    while (remaining > 0) {
      await deps.sleep(remaining);
      remaining = restartReservation.remaining();
    }
    proc = deps.spawn(args, { cwd: directory, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    restartReservation.trackWorkerTurn(driveClaudeTurn(location.cliSessionId, message, proc));
    stderr = new Response(proc.stderr).text().catch(() => '');
    const exited = (code: number) => {
      exit = code;
      if (confirmed) afterTurn?.();
    };
    proc.exited.then(exited, (error: unknown) => {
      stderr = Promise.resolve(error instanceof Error ? error.message : String(error));
      exited(-1);
    });
  } catch (error) {
    return reject('not_delivered', error instanceof Error ? error.message : String(error));
  }
  for (let poll = 1; ; poll++) {
    const path = await locateClaudeTranscript(deps.projectsDir, location);
    const found = claudeTurnInput(await readLinesAfter(path, before).catch(() => []), message);
    if (found) {
      confirmed = true;
      if (exit !== undefined) afterTurn?.();
      return { ok: true, value: found };
    }
    if (exit !== undefined && exit !== 0)
      return claudeCliFailure(
        { stderr: await stderr },
        `claude -p exited with ${exit}.`,
        deps.now()
      );
    if (poll >= polls) {
      proc.kill('SIGKILL');
      return reject('not_delivered', 'the message did not appear in the session transcript');
    }
    await deps.sleep(DELIVERY_POLL_MS);
  }
}

export async function startClaudeSession(
  folder: string,
  request: StartRequest,
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache
): Promise<Result<WorkStarted>> {
  const cliSessionId = deps.newId();
  const sessionId = `local_${cliSessionId}`;
  const prepared = request.preparation
    ? await deps.prepareExecution!(request.preparation, {
        directory: folder,
        destination: join(workerRoot(), 'claude-worktrees', basename(folder), cliSessionId),
      })
    : null;
  if (prepared && !prepared.ok) return prepared;
  const sandboxed = !!prepared && workerSandboxOn(request.preparation?.sandbox);
  if (prepared && sandboxed) {
    try {
      const checkout = await deps.gitCheckout(folder);
      await installClaudeNativeWrites(prepared.value.directory, [folder, checkout?.repo ?? folder]);
    } catch (error) {
      await prepared.value.release();
      await releaseWorkerSandbox(prepared.value.directory);
      return reject(
        'preparation_failed',
        `Could not install native write policy: ${String(error)}`
      );
    }
  }
  const placement = planWorkPlacement(
    prepared || request.inPlace ? null : await deps.gitCheckout(folder).catch(() => null)
  );
  const worktree = placement.kind === 'worktree' ? `neo-${cliSessionId.slice(0, 8)}` : null;
  const permissionMode = request.permissionMode ?? deps.permissionMode?.() ?? 'auto';
  const cwd =
    placement.kind === 'worktree' && worktree
      ? join(placement.repo, '.claude', 'worktrees', worktree)
      : (prepared?.value.directory ?? folder);
  let writeEnvironment: (() => Promise<void>) | null = null;
  if (!worktree) {
    try {
      writeEnvironment = await prepareClaudeWorkEnvironment(cwd);
    } catch (error) {
      await prepared?.value.release();
      if (prepared) await releaseWorkerSandbox(prepared.value.directory);
      return reject('preparation_failed', `Could not persist work locations: ${String(error)}`);
    }
  }
  const opened = await runToExit(
    deps,
    [
      'claude',
      '-p',
      '--session-id',
      cliSessionId,
      '-n',
      request.title,
      '--permission-mode',
      permissionMode,
      ...claudeModelArgs(request),
      '--max-turns',
      '1',
      '--tools',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      ...(worktree ? ['--worktree', worktree] : []),
      '--settings',
      sandboxed
        ? join(cwd, '.claude/settings.local.json')
        : JSON.stringify({ env: workerWorkEnvironment(cwd) }),
      '--append-system-prompt',
      `${workerWorkLocationsBrief(cwd)}\nOpen the PR on the session's own branch; if it was opened on another branch, immediately attach it by its URL with ccd_pr bind_pr. Then call ccd_pr set_monitor with that URL and auto_fix and address_comments set to true.`,
      '--',
      CLAUDE_DESKTOP_PREPARE,
    ],
    prepared?.value.directory ?? folder
  ).catch((error: unknown) => ({ code: -1, stdout: '', stderr: String(error) }));
  const location = { cliSessionId, cwd, originCwd: folder };
  if (opened.code !== 0)
    return claudeCliFailure(opened, `Claude preparation exited with ${opened.code}.`, deps.now());
  const path = await locateClaudeTranscript(deps.projectsDir, location);
  const lines = await readLinesAfter(path, 0).catch(() => []);
  const input = claudeTurnInput(lines, CLAUDE_DESKTOP_PREPARE);
  if (!path || !input)
    return reject('not_delivered', 'the message did not appear in the session transcript');
  const [first] = await readClaudeTurnFacts(path, undefined, 1).catch(() => []);
  const startedTurnId =
    input.inputId &&
    first?.inputs.includes(input.inputId) &&
    lines.some((line) => parseClaudeEntry(line)?.uuid === first.id)
      ? first.id
      : undefined;
  const record: ClaudeDesktopRecord = {
    sessionId,
    cliSessionId,
    cwd,
    title: request.title,
    isArchived: false,
    lastActivityAt: deps.now(),
    permissionMode,
  };
  cache.set(`${STARTED_KEY}${sessionId}`, { modifiedAt: 0, records: [record] });
  if (placement.kind === 'worktree')
    await allowClaudeWorktreeEdits(placement.repo, cwd).catch((error: unknown) =>
      log.warn(`${cwd} will ask before each edit:`, error)
    );
  const imported = await (writeEnvironment
    ? writeEnvironment()
    : prepareClaudeWorkEnvironment(cwd).then((write) => write())
  )
    .then(() => importClaudeDesktopSession(cliSessionId, cwd, deps))
    .catch((error: unknown): Rejected & { handedOff?: true } =>
      reject('not_delivered', `Could not open prepared worker: ${String(error)}`)
    );
  const started = async (opened: ClaudeDesktopRecord): Promise<WorkStarted> => ({
    ...toClaudeWork(opened, new Map(), deps.machine),
    ...(startedTurnId ? { startedTurnId } : {}),
    ...withClaudeIdentity(await readClaudeTranscript(location, deps)),
    place: { machine: deps.machine, folder, name: request.place.name },
    ...workExecutionLocation(opened.cwd, deps.machine),
    ...(worktree || prepared ? { checkout: cwd } : {}),
    status: 'queued',
  });
  if (!imported.ok) {
    const { handedOff, ...refused } = imported;
    return {
      ...refused,
      detail: `${refused.detail} Prepared session ${sessionId} and its execution directory are retained at ${cwd} for handoff recovery.`,
      ...(handedOff ? { prepared: await started(record) } : {}),
    };
  }
  return { ok: true, value: await started(imported.value) };
}

const runClaudeDesktopStart = (superpipe({})('claude-desktop-start-work') as PipelineAPI)
  .input(['request', 'deps', 'cache', 'context'])
  .pipe(selectClaudeStartFolder, ['request', 'deps'], 'result:outcome')
  .pipe(startClaudeSession, ['outcome', 'request', 'deps', 'cache'], 'outcome')
  .endAsync('outcome') as (
  request: StartRequest,
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache,
  context: WorkCallContext
) => Promise<Result<WorkStarted>>;

async function recordRefusalLimit<T>(
  outcome: Promise<Result<T>>,
  deps: Pick<ClaudeDesktopAdapterDeps, 'usageLimited' | 'now'>
): Promise<Result<T>> {
  const result = await outcome;
  if (!result.ok && result.reason === 'usage_limited')
    await deps.usageLimited?.({ text: result.detail, at: deps.now() });
  return result;
}

export function createClaudeDesktopAdapter(deps: ClaudeDesktopAdapterDeps): WorkAdapter {
  const cache: ClaudeRecordCache = new Map();
  const reused = {
    ...deps,
    liveSessions: deps.liveSessionsListed ?? deps.liveSessions,
  };
  const listed = shareInFlight(() => loadClaudeDesktopRecords(reused, cache));
  return {
    id: 'claude-desktop',
    identity: { fixedProvider: 'anthropic', configurable: false },
    usageSource: {
      source: 'claude',
      sessionIds: async (ids) => {
        const wanted = new Set(ids);
        return new Map(
          (await loadClaudeDesktopRecords(deps, cache)).flatMap((record) =>
            wanted.has(record.sessionId) && record.cliSessionId
              ? [[record.sessionId, [record.cliSessionId]] as const]
              : []
          )
        );
      },
    },
    readInput: async (id, marker) => {
      const record = (await loadClaudeDesktopRecords(deps, cache)).find(
        (row) => row.sessionId === id
      );
      return record?.cliSessionId && deps.readInput
        ? deps.readInput(record.cliSessionId, marker)
        : null;
    },
    supportsStartPreparation: !!deps.prepareExecution,
    permissionModes: NEO_WORKER_PERMISSION_MODES,
    capabilities: [
      'find',
      'start',
      'send',
      'steer',
      'status',
      'turns',
      'archive',
      'unarchive',
      ...(deps.mods ? (['queue', 'stop', 'withdraw'] as const) : []),
    ],
    ...(deps.mods
      ? {
          queue: (ref: WorkRef, text: string, context: WorkCallContext) =>
            runClaudeDesktopMods(
              ref,
              { kind: 'queue', value: text },
              context,
              deps,
              cache
            ) as Promise<Result<WorkDelivery>>,
          stop: (ref: WorkRef, context: WorkCallContext) =>
            runClaudeDesktopMods(ref, { kind: 'stop' }, context, deps, cache) as Promise<
              Result<{ stopped: boolean }>
            >,
          withdraw: (ref: WorkRef, id: string, context: WorkCallContext) =>
            runClaudeDesktopMods(
              ref,
              { kind: 'withdraw', value: id },
              context,
              deps,
              cache
            ) as Promise<Result<WorkWithdrawal>>,
        }
      : {}),
    find: async (query) =>
      runClaudeDesktopFind(
        query,
        reused,
        ({ strict }) => (strict ? loadClaudeDesktopRecords(reused, cache, strict) : listed()),
        query.text && !query.spaceId && deps.searchChats ? await deps.searchChats(query.text) : []
      ),
    sessions: async () => {
      const { readRecords } = deps;
      const records = readRecords
        ? withStartedRecords(
            await runLagPhase('scanner:claude_desktop', () => readRecords(deps.sessionsDir)),
            cache
          )
        : await loadClaudeDesktopRecords(reused, cache);
      const live = new Map(
        (await loadLiveClaudeSessions(deps, records)).map((row) => [row.sessionId, row.status])
      );
      return records.map((record) => ({
        id: record.sessionId,
        name: record.title,
        status: claudeDesktopWorkStatus(record, live),
        ...(record.isArchived ? { archived: true } : {}),
        lastActivityAt: record.lastActivityAt,
      }));
    },
    start: (request, context) =>
      recordRefusalLimit(runClaudeDesktopStart(request, deps, cache, context), deps),
    send: (ref, message, context) => runClaudeDesktopSend(ref, message, deps, cache, context),
    steer: (ref, message, context) => runClaudeDesktopSend(ref, message, deps, cache, context),
    status: (ref, since, receipt) => runClaudeDesktopStatus(ref, deps, cache, since, receipt),
    turns: async (ref, cursor, limit) => {
      const record = (await loadClaudeDesktopRecords(deps, cache)).find(
        (row) => row.sessionId === ref.id
      );
      const path = record && (await locateClaudeTranscript(deps.projectsDir, record));
      return path
        ? { ok: true, value: { turns: await readClaudeTurnFacts(path, cursor, limit) } }
        : reject('not_found', `No transcript for Claude Desktop session ${ref.id}.`);
    },
    archive: (ref, admit, protection, _admitRelated, checkInput, byHuman) =>
      archiveClaudeSession(ref, admit, deps, protection, checkInput, byHuman),
    unarchive: (ref) => unarchiveClaudeSession(ref, deps),
  };
}

async function unarchiveClaudeSession(
  ref: WorkRef,
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<WorkUnarchived>> {
  const records: ClaudeRecordCache = new Map();
  await readClaudeDesktopRecords(deps.sessionsDir, records);
  const matches = [...records.values()].flatMap((entry) =>
    entry.records.filter((record) => record.sessionId === ref.id)
  );
  if (matches.length !== 1)
    return reject('not_found', 'Expected exactly one Claude session record.');
  const [record] = matches;
  if (!record.isArchived) return { ok: true, value: { unarchived: false } };
  if (!deps.unarchiveInApp)
    return reject('unsupported', 'Unarchiving in Claude Desktop needs the Claude Desktop helper.');
  const restored = await deps.unarchiveInApp({ sessionId: record.sessionId, title: record.title });
  return restored.ok ? { ok: true, value: { unarchived: true } } : restored;
}

async function archiveClaudeSession(
  ref: WorkRef,
  admit: ArchiveAdmission,
  deps: ClaudeDesktopAdapterDeps,
  protection?: WorktreeProtection,
  checkInput?: ArchiveInputCheck,
  byHuman = false
): Promise<Result<WorkArchived>> {
  const records: ClaudeRecordCache = new Map();
  await readClaudeDesktopRecords(deps.sessionsDir, records);
  const paths = [...records].filter(([, entry]) =>
    entry.records.some((record) => record.sessionId === ref.id)
  );
  if (paths.length !== 1) return reject('not_found', 'Expected exactly one Claude session record.');
  const live = await deps.liveSessions();
  const record = ClaudeDesktopRecordSchema.parse(JSON.parse(readFileSync(paths[0][0], 'utf8')));
  if (record.sessionId !== ref.id) return reject('not_found', 'The Claude session changed.');
  if (
    record.cliSessionId &&
    live.some(
      (session) =>
        session.sessionId === record.cliSessionId &&
        !['idle', 'done', 'completed'].includes(session.status)
    )
  )
    return reject('busy', 'The Claude session still has a live turn.');
  const refused = await admit();
  if (refused) return refused;
  const cwd = record.cwd;
  const cleanup = () =>
    cwd
      ? cleanupOwnedWorktree(
          cwd,
          basename(dirname(cwd)) === 'worktrees' && basename(dirname(dirname(cwd))) === '.claude'
            ? [dirname(cwd)]
            : [join(workerRoot(), 'claude-worktrees')],
          { protection }
        )
      : Promise.resolve(undefined);
  if (record.isArchived) {
    const worktree = await cleanup();
    return { ok: true, value: { archived: false, ...(worktree ? { worktree } : {}) } };
  }
  if (!deps.archiveInApp)
    return reject('unsupported', 'Archiving in Claude Desktop needs the Claude Desktop helper.');
  if (await recordOfAnotherLogin(paths[0][0], deps))
    return reject(
      'unsupported',
      `${record.title} belongs to another Claude Desktop login, so the signed-in Desktop cannot archive it. Sign in to that login to archive it.`
    );
  if (
    !byHuman &&
    remoteControlKeptOn(record) &&
    live.some(({ sessionId, owner }) => sessionId === record.cliSessionId && owner === 'desktop')
  )
    return reject(
      REMOTE_CONTROL_ON,
      `Remote Control is on for ${record.title}, and only a person can turn it off. Close the session in Claude Desktop, or turn Remote Control off there and ask again.`
    );
  const target = { sessionId: record.sessionId, title: record.title };
  const archived = await deps.archiveInApp(target, checkInput);
  if (!archived.ok) return archived;
  const resumed = await checkInput?.();
  if (resumed) {
    if (resumed.reason === 'human_input' && deps.unarchiveInApp) {
      const restored = await deps.unarchiveInApp(target);
      if (!restored.ok) return restored;
    }
    return resumed;
  }
  const worktree = await cleanup();
  return { ok: true, value: { archived: true, ...(worktree ? { worktree } : {}) } };
}
import type { RemoteControlState } from '@hyperneo/shared/types/remote-control';
