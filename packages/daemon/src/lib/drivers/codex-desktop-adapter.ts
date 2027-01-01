import { prepareWorkerOutputs } from '../work-cleanup/output-ownership.ts';
import { constants } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { CODEX_WORKER_INSTRUCTIONS } from '@hyperneo/prompts';
import { NEO_WORKER_PERMISSION_MODES } from '@hyperneo/shared/types/settings';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import {
  readCodexSnapshot,
  readCodexThread,
  readCompleteCodexSnapshot,
} from '../../storage/codex-desktop-read.ts';
import type { CodexApprovalReview } from '../../storage/sdk-status-reader.ts';
import { runLagPhase } from '../event-loop-activity.ts';
import { Logger } from '../logger.ts';
import {
  skippedDirectories,
  workerWorkEnvironment,
  workerWorkLocationsBrief,
} from '../work-locations.ts';
import { codexHeartbeatQuiet } from './codex-heartbeat.ts';
import {
  codexClientInput,
  codexUserInput,
  compactCodexStatusLine,
  INJECTED_INPUT,
  messageText,
  parseLine,
} from './codex-rollout-lines.ts';
import { lockCodexSessionName } from './codex-session-name-lock.ts';
import { readCodexTurnFacts } from './codex-turn-reader.ts';
import { type WorkExecutionPreparer, workStartPreparation } from './start-preparation.ts';
import { withWorkerProvenance } from './worker-provenance.ts';
import {
  codexWorkerSandbox,
  persistCodexWorkerProfile,
  prepareWorkerSandbox,
  releaseWorkerSandbox,
  requireCodexWorkerProfile,
  resumeWorkerSandbox,
  workerSandboxMarked,
  workerSandboxOn,
  workerWritableRoots,
} from './worker-sandbox.ts';

export {
  readCodexSnapshot,
  readCodexThread,
  withCodexState,
} from '../../storage/codex-desktop-read.ts';

import type { WorkChatMatch } from '../../storage/work-chat-search.ts';
import type { SpawnFn } from '../runtime-spawn/index.ts';
import {
  type CodexAppServer,
  CodexRequestError,
  compactCodexThread,
  resumeCodexThread,
} from './codex-app-server.ts';
import {
  type CodexSendGate,
  codexDesktopIpcAbsent,
  codexDesktopIpcListening,
  requestCodexDesktopCompaction,
  steerCodexDesktopTurn,
} from './codex-desktop-handoff.ts';
import { codexInterruptFailure } from './codex-interrupt-failure.ts';
import type { CodexLiveRequests, CodexThreadFacts } from './codex-live-requests.ts';
import { readCodexModels, selectCodexConfiguration } from './codex-start-configuration.ts';
import {
  admitCodexStatus,
  type CodexRolloutTurn,
  type CodexStatusDecision,
  createCodexListing,
  decideCodexStatus,
  listedCodexStatus,
} from './codex-work-status.ts';
import { workExecutionLocation } from './execution-location.ts';
import { skipLocatedQuery } from './hyperneo-adapter.ts';
import { matchChatsBy } from './match-chats.ts';
import { withChatEvidence } from './places.ts';
import { workStartConfiguration } from './start-configuration.ts';
import { selectLocalStartFolder, type StartFolderDeps } from './start-folder.ts';
import {
  readOlderTranscriptInput,
  readOpenTailLines,
  readTailLines,
  transcriptHumanInputSince,
} from './transcript-tail.ts';
import type {
  ArchiveAdmission,
  ArchiveInputCheck,
  FindQuery,
  PlaceGroup,
  Rejected,
  Result,
  StartRequest,
  WorkAdapter,
  WorkDelivery,
  WorkDetail,
  WorkExchangeEntry,
  WorkInput,
  WorkRef,
  WorkStarted,
  WorkStatus,
  WorkSummary,
  WorkArchived,
  WorkUnarchived,
  WorkTurnFact,
  WorkTurnQuestion,
  WorkWithdrawal,
} from './types.ts';
import {
  boundExchange,
  exchangeEntry,
  recentWorkInputs,
  TURN_REPLIES,
  turnReplies,
  turnReply,
  WORK_AGENT_INPUT,
  type WorkExchange,
  withExchange,
  workEntryTime,
  workInput,
} from './work-messages.ts';
import { reject } from './work-operations.ts';
import {
  cleanupOwnedWorktree,
  type GitCheckout,
  prepareWorkerFolder,
  withCodexArchiveWorktree,
  type WorktreeArchiveLock,
  type WorktreeProtection,
} from './work-placement.ts';
import { gitWorktreeProject } from './worktree-project.ts';
import { WORKER_COMPACTION_TIMEOUT_MS } from './worker-compaction.ts';
import { resolveCompactionPolicy } from '../neo/session-policy.ts';

const THREADS_PER_PLACE = 20;
const RECENT_MS = 2 * 60_000;
const CODEX_CACHE_MS = 30 * 60_000;
const TURN_SCAN_BYTES = 256 * 1024;
const ROLLOUT_TAIL_BYTES = 4 * 1024 * 1024;
const QUEUE_TIMEOUT_MS = 30_000;
const START_RECEIPT_TRIES = 10;
const START_RECEIPT_WAIT_MS = 200;
const TURN_MARKERS = new Set(['task_started', 'task_complete', 'turn_aborted']);
const CODEX_ASK_TOOL = 'request_user_input_async';
const CODEX_ASK_REPLY =
  /^<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>$/;
const CodexAsk = z.object({
  questions: z
    .array(z.object({ title: z.string().trim().min(1), options: z.array(z.string()).optional() }))
    .min(1),
});

export interface CodexRootRow {
  projectId?: string;
  name: string;
  folder: string;
  lastActiveAt: number;
}

export interface CodexFolderRow {
  folder: string;
  openCount: number;
  archivedCount: number;
  lastActiveAt: number;
}

export interface CodexThreadRow {
  id: string;
  title: string;
  folder: string;
  archived: number;
  updatedAt: number;
}

export type CodexSnapshotMode = 'strict' | 'reconcile';

export interface CodexSnapshot {
  roots: CodexRootRow[];
  folders: CodexFolderRow[];
  threads: CodexThreadRow[];
}

const sendLog = new Logger('codex-send');

export interface CodexDesktopAdapterDeps {
  outputJob?: (id: string) => Promise<string | undefined>;
  admitWork?: <T>(send: () => Promise<T>) => Promise<T>;
  prepareExecution?: WorkExecutionPreparer;
  statePath: string;
  readSnapshot?: (
    statePath: string,
    includeClosed: boolean,
    idPrefix?: string,
    fullTitles?: boolean,
    mode?: CodexSnapshotMode
  ) => Promise<CodexSnapshot>;
  readApprovalReviews?: () => Promise<CodexApprovalReview[]>;
  readThread?: (statePath: string, id: string) => Promise<CodexThreadDetail | null>;
  desktopSocketPath?: string;
  desktopRunning?: () => Promise<boolean>;
  worktreesDir: string;
  machine: string;
  now: () => number;
  spawn: SpawnFn;
  appServer: () => Promise<CodexAppServer>;
  bootstrapServer: () => Promise<CodexAppServer>;
  prepareDesktopProject: (folder: string, server: CodexAppServer) => Promise<string>;
  startDesktopTurn: (threadId: string, request: Record<string, unknown>) => Promise<string>;
  folderExists: StartFolderDeps['folderExists'];
  makeFolder: StartFolderDeps['makeFolder'];
  homeDir: string;
  gitCheckout: (folder: string) => Promise<GitCheckout | null>;
  newId: () => string;
  searchChats?: (text: string) => Promise<readonly WorkChatMatch[]>;
  liveRequests?: Pick<CodexLiveRequests, 'facts' | 'reconcile'>;
  queuedInputs?: {
    read(
      threadId: string,
      clientMessageIds: string[]
    ): Promise<{ id: string; clientMessageId: string }[]>;
    drop(id: string, outcome: Rejected & { clientMessageId: string }): Promise<void>;
  };
}

export interface CodexThreadDetail {
  thread: CodexThreadRow & {
    rolloutPath: string;
    branch?: string | null;
    approvalMode?: string | null;
  };
  roots: CodexRootRow[];
  linkedPrs?: string[];
}

export interface CodexTurnState {
  model?: string;
  effort?: string;
  turnEnds?: WorkDetail['turnEnds'];
  marker: string | null;
  outcome?: 'asked' | 'errored';
  question?: WorkTurnQuestion;
  reply: string | null;
  replyAt?: number;
  inputs?: WorkInput[];
  humanInputSince?: boolean;
  exchange?: WorkExchange;
  inputEvidence?: CodexInputEvidence;
}

type Gate<Value> = { value: Value } | { reason: Rejected };

interface CodexPlace extends CodexFolderRow {
  name: string;
  known: boolean;
}

export async function codexProjectFolder(
  folder: string,
  roots: readonly CodexRootRow[],
  worktreesDir: string
): Promise<string> {
  if (!folder.startsWith(`${worktreesDir}/`)) return folder;
  const project = await gitWorktreeProject(folder);
  return roots.some((root) => root.folder === project) ? project : folder;
}

function codexPlaces(snapshot: CodexSnapshot, folders: ReadonlyMap<string, string>): CodexPlace[] {
  const places = new Map<string, CodexPlace>();
  for (const root of snapshot.roots) {
    places.set(root.folder, {
      ...root,
      name: root.name || basename(root.folder) || root.folder,
      openCount: 0,
      archivedCount: 0,
      known: true,
    });
  }
  for (const row of snapshot.folders) {
    const folder = folders.get(row.folder) ?? row.folder;
    const place = places.get(folder) ?? {
      folder,
      name: basename(folder) || folder,
      openCount: 0,
      archivedCount: 0,
      lastActiveAt: 0,
      known: false,
    };
    places.set(folder, {
      ...place,
      openCount: place.openCount + row.openCount,
      archivedCount: place.archivedCount + row.archivedCount,
      lastActiveAt: Math.max(place.lastActiveAt, row.lastActiveAt),
    });
  }
  return [...places.values()];
}

function codexStatus(thread: CodexThreadRow, now: number): WorkStatus {
  if (thread.archived) return 'stopped';
  return now - thread.updatedAt < RECENT_MS ? 'running' : 'done';
}

export function matchCodexThreads(
  chats: readonly WorkChatMatch[]
): ReadonlyMap<string, WorkChatMatch> {
  return matchChatsBy(chats, (chat) => (chat.kind === 'codex' ? chat.sessionId : null));
}

async function resolveCodexFolders(snapshot: CodexSnapshot, deps: CodexDesktopAdapterDeps) {
  return runLagPhase('scanner:codex_desktop:worktrees', () =>
    Promise.all(
      [...new Set([...snapshot.folders, ...snapshot.threads].map((row) => row.folder))].map(
        async (folder) =>
          [folder, await codexProjectFolder(folder, snapshot.roots, deps.worktreesDir)] as const
      )
    ).then((entries) => new Map(entries))
  );
}

export type CodexListThread = (thread: CodexThreadRow) => {
  status: WorkStatus;
  lastActivityAt: number;
};

export function buildCodexGroups(
  snapshot: CodexSnapshot,
  query: FindQuery,
  deps: Omit<CodexDesktopAdapterDeps, 'statePath'>,
  matched: ReadonlyMap<string, WorkChatMatch>,
  folders: ReadonlyMap<string, string>,
  list: CodexListThread
): PlaceGroup[] {
  const text = query.text?.toLowerCase();
  return codexPlaces(snapshot, folders)
    .filter((place) => !query.folder || place.folder === query.folder)
    .filter((place) => query.includeClosed || place.openCount > 0 || place.known)
    .flatMap((place) => {
      const placeMatches = !text || `${place.name} ${place.folder}`.toLowerCase().includes(text);
      const where = { machine: deps.machine, folder: place.folder, name: place.name };
      const project = snapshot.roots.find((root) => root.folder === place.folder);
      const toolProject = project?.projectId
        ? { id: `codex:${project.projectId}`, name: project.name }
        : undefined;
      const linked = { ...where, ...(toolProject ? { toolProject } : {}) };
      const work: WorkSummary[] = snapshot.threads
        .filter((thread) => folders.get(thread.folder) === place.folder)
        .filter((thread) => !query.idPrefix || thread.id.startsWith(query.idPrefix))
        .filter(
          (thread) =>
            placeMatches ||
            matched.has(thread.id) ||
            thread.title.toLowerCase().includes(text ?? '')
        )
        .map((thread) =>
          withChatEvidence(
            {
              ref: { adapter: 'codex-desktop', id: thread.id },
              title: thread.title,
              place: linked,
              ...workExecutionLocation(thread.folder, deps.machine),
              ...list(thread),
              link: `codex://threads/${thread.id}`,
            },
            matched.get(thread.id)
          )
        )
        .sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
        .slice(0, query.all ? undefined : THREADS_PER_PLACE);
      if ((query.idPrefix || !placeMatches) && work.length === 0) return [];
      return [
        {
          place: linked,
          lastActivityAt: place.lastActiveAt,
          openCount: place.openCount,
          archivedCount: place.archivedCount,
          adapters: ['codex-desktop'],
          work,
        },
      ];
    });
}

export async function loadCodexSnapshot(
  query: FindQuery,
  deps: CodexDesktopAdapterDeps,
  fullTitles = false,
  reconcileIndexed = false
): Promise<CodexSnapshot> {
  return runLagPhase('scanner:codex_desktop', () =>
    deps.readSnapshot
      ? deps.readSnapshot(
          deps.statePath,
          query.includeClosed,
          query.idPrefix,
          fullTitles,
          query.strict ? 'strict' : reconcileIndexed ? 'reconcile' : undefined
        )
      : query.strict
        ? readCompleteCodexSnapshot(deps.statePath, query.includeClosed, query.idPrefix, fullTitles)
        : readCodexSnapshot(deps.statePath, query.includeClosed, query.idPrefix, fullTitles, {
            sessionSyncIds: reconcileIndexed ? [] : undefined,
          })
  );
}

const runCodexFind = (superpipe({})('codex-find-work') as PipelineAPI)
  .input(['query', 'deps', 'chats', 'list'])
  .pipe(skipLocatedQuery, 'query', 'result:groups')
  .pipe(loadCodexSnapshot, ['query', 'deps'], 'snapshot')
  .pipe(matchCodexThreads, 'chats', 'matched')
  .pipe(resolveCodexFolders, ['snapshot', 'deps'], 'folders')
  .pipe(
    (
      snapshot: CodexSnapshot,
      query: FindQuery,
      deps: CodexDesktopAdapterDeps,
      matched: ReadonlyMap<string, WorkChatMatch>,
      folders: ReadonlyMap<string, string>,
      list: CodexListThread
    ) =>
      runLagPhase('scanner:codex_desktop:groups', () =>
        buildCodexGroups(snapshot, query, deps, matched, folders, list)
      ),
    ['snapshot', 'query', 'deps', 'matched', 'folders', 'list'],
    'groups'
  )
  .endAsync('groups') as (
  query: FindQuery,
  deps: CodexDesktopAdapterDeps,
  chats: readonly WorkChatMatch[],
  list: CodexListThread
) => Promise<PlaceGroup[]>;

export async function readRolloutTail(path: string, bytes = ROLLOUT_TAIL_BYTES): Promise<string[]> {
  return (await readTailLines(path, bytes)).lines;
}

function withReplyAt(state: CodexTurnState, replyAt: number | undefined): CodexTurnState {
  return state.reply !== null && replyAt !== undefined ? { ...state, replyAt } : state;
}

function codexAskQuestion(payload: Record<string, unknown>, at: number) {
  let raw: unknown;
  try {
    raw = JSON.parse(String(payload.arguments));
  } catch {
    return {};
  }
  const parsed = CodexAsk.safeParse(raw);
  if (!parsed.success || typeof payload.call_id !== 'string') return {};
  const { questions } = parsed.data;
  const question: WorkTurnQuestion = {
    id: payload.call_id,
    at,
    text: questions.map((item) => item.title).join('\n'),
    actions: questions.length === 1 ? (questions[0].options ?? []) : [],
  };
  return { question };
}

function answeredAsks(text: string): string[] {
  const body = text.match(CODEX_ASK_REPLY)?.[1];
  if (!body) return [];
  try {
    return (JSON.parse(body) as { questionItemId?: unknown }[]).flatMap((item) => {
      const key: unknown = JSON.parse(String(item.questionItemId));
      return Array.isArray(key) && typeof key[1] === 'string' ? [key[1]] : [];
    });
  } catch {
    return [];
  }
}

function completedTurnAsked(
  lines: readonly string[],
  end: number
): Pick<CodexTurnState, 'outcome' | 'question'> {
  const answered = new Set<string>();
  for (let index = end - 1; index >= 0; index--) {
    const entry = parseLine(lines[index]);
    const payload = entry?.payload ?? {};
    if (entry?.type === 'event_msg' && TURN_MARKERS.has(String(payload.type))) return {};
    if (entry?.type !== 'response_item') continue;
    if (payload.type === 'function_call' && payload.name === CODEX_ASK_TOOL) {
      if (answered.has(String(payload.call_id))) continue;
      return {
        outcome: 'asked',
        ...codexAskQuestion(payload, workEntryTime(entry.timestamp) ?? 0),
      };
    }
    const asked = messageText(payload, 'user');
    if (asked === null) continue;
    for (const id of answeredAsks(asked)) answered.add(id);
    if (!INJECTED_INPUT.test(asked)) return {};
  }
  return {};
}

function completedTurnOutcome(
  payload: Record<string, unknown>,
  lines: readonly string[],
  index: number
): Pick<CodexTurnState, 'outcome' | 'question'> {
  if (payload.type !== 'task_complete') return {};
  if (payload.error) return { outcome: 'errored' };
  return completedTurnAsked(lines, index);
}

export function codexTurnState(lines: readonly string[]): CodexTurnState {
  let end: Pick<CodexTurnState, 'marker' | 'outcome' | 'question'> | null = null;
  const said: string[] = [];
  let replyAt: number | undefined;
  for (let index = lines.length - 1; index >= 0; index--) {
    const entry = parseLine(lines[index]);
    const payload = entry?.payload ?? {};
    const marker = entry?.type === 'event_msg' && TURN_MARKERS.has(String(payload.type));
    if (marker && end) break;
    if (marker)
      end = { marker: String(payload.type), ...completedTurnOutcome(payload, lines, index) };
    const text =
      entry?.type === 'response_item'
        ? messageText(payload, 'assistant')
        : marker && typeof payload.last_agent_message === 'string'
          ? payload.last_agent_message
          : null;
    if (text && said[0] !== text) {
      said.unshift(text);
      replyAt ??= workEntryTime(entry?.timestamp);
    }
    if (payload.type === 'task_started' && marker) break;
  }
  return withReplyAt({ marker: null, ...end, reply: turnReply(said) }, replyAt);
}

const PREVIOUS_CODEX_WORKER_INSTRUCTIONS = [
  'To trim this thread\'s PR links, call mcp__codex_app__list_artifacts, check each PR\'s GitHub state, then call mcp__codex_app__remove_artifact({artifact_type:"pull_request", url}) for merged/closed PRs; own thread only; never edit ~/.codex state files directly.\nPass yield_time_ms 30000 to exec_command. While a command still runs, wait with one empty write_stdin of yield_time_ms 60000, and give the enclosing exec or wait call the same time; each returns as soon as the command exits, so never poll in short steps.\nTo wake this thread later, run `hyperneo wake in <minutes> <note>` (or `hyperneo wake every <minutes> <note>`; `hyperneo wake list`, `hyperneo wake delete <id>`), then end your turn; the daemon sends the note here when due.',
  'Pass yield_time_ms 30000 to exec_command; while it runs, wait with one empty write_stdin of yield_time_ms 60000 (give the enclosing wait call the same). It returns as soon as the command exits, so never poll in short steps.\nTo wake this thread later, run `hyperneo wake in|every <minutes> <note>` (`hyperneo wake list`, `hyperneo wake delete <id>`), then end your turn; the daemon sends the note when due.',
];

function codexHumanInput(payload: Record<string, unknown>, text: string): boolean {
  if (
    text.endsWith(WORK_AGENT_INPUT) ||
    text.endsWith(CODEX_WORKER_INSTRUCTIONS.trim()) ||
    PREVIOUS_CODEX_WORKER_INSTRUCTIONS.some((previous) => text.endsWith(previous))
  )
    return false;
  const metadata = payload.internal_chat_message_metadata_passthrough as
    | { content_item_metadata?: { provenance?: { type?: string } }[] }
    | undefined;
  const parts = metadata?.content_item_metadata;
  if (Array.isArray(parts) && parts.length)
    return parts.some(
      ({ provenance }) => provenance?.type !== 'agents_md' && provenance?.type !== 'harness'
    );
  return (
    !INJECTED_INPUT.test(text) &&
    !text.includes('Neo routed this to you:') &&
    !text.startsWith('# AGENTS.md instructions')
  );
}

function codexHumanEntry(entry: NonNullable<ReturnType<typeof parseLine>>): boolean {
  return (
    entry.type === 'response_item' &&
    entry.payload?.type === 'message' &&
    entry.payload.role === 'user' &&
    codexHumanInput(entry.payload, messageText(entry.payload, 'user') ?? '')
  );
}

export function codexRecentInputs(lines: readonly string[], since?: number): WorkInput[] {
  return recentWorkInputs(
    lines.flatMap((line) => {
      const entry = parseLine(line);
      if (entry?.type !== 'response_item') return [];
      const payload = entry.payload ?? {};
      const text = messageText(payload, 'user');
      if (!text) return [];
      const human = codexHumanInput(payload, text);
      if (!human && INJECTED_INPUT.test(text)) return [];
      const input = workInput(
        workEntryTime(entry.timestamp),
        text,
        human,
        codexUserInput(entry)?.id
      );
      return input ? [input] : [];
    }),
    since
  );
}

export function codexExchange(
  lines: readonly string[],
  since: number,
  truncated: boolean
): WorkExchange {
  const entries: WorkExchangeEntry[] = [];
  let earliest: number | undefined;
  for (const line of lines) {
    const entry = parseLine(line);
    if (!entry) continue;
    const at = workEntryTime(entry.timestamp);
    earliest ??= at;
    const payload = entry.payload ?? {};
    const said = entry.type === 'response_item' ? messageText(payload, 'assistant') : null;
    const asked = entry.type === 'response_item' ? messageText(payload, 'user') : null;
    const final =
      entry.type === 'event_msg' &&
      payload.type === 'task_complete' &&
      typeof payload.last_agent_message === 'string'
        ? payload.last_agent_message
        : null;
    const next =
      said !== null
        ? exchangeEntry(at, 'agent', said, since)
        : asked !== null && !INJECTED_INPUT.test(asked)
          ? exchangeEntry(at, 'user', asked, since)
          : final !== null
            ? exchangeEntry(at, 'agent', final, since)
            : null;
    const last = entries.at(-1);
    if (next && !(final !== null && last?.role === 'agent' && last.text === next.text))
      entries.push(next);
  }
  return boundExchange(entries, truncated && (earliest === undefined || earliest > since));
}

function latestCodexTurnMarker(lines: readonly string[]): Record<string, unknown> | undefined {
  for (const line of [...lines].reverse()) {
    const entry = parseLine(line);
    const payload = entry?.payload ?? {};
    if (entry?.type === 'event_msg' && TURN_MARKERS.has(String(payload.type))) return payload;
  }
}

export function activeCodexTurn(lines: readonly string[]): string | null | undefined {
  const marker = latestCodexTurnMarker(lines);
  if (!marker) return undefined;
  return marker.type === 'task_started' && typeof marker.turn_id === 'string'
    ? marker.turn_id
    : null;
}

export async function readOpenCodexTurn(rolloutPath: string): Promise<string | null> {
  const handle = await open(rolloutPath, 'r');
  try {
    const { size } = await handle.stat();
    const fragments: Buffer[] = [];
    for (let end = size; end > 0; ) {
      const start = Math.max(0, end - TURN_SCAN_BYTES);
      const chunk = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
      if (bytesRead !== chunk.length) throw new Error('Short read while scanning Codex turn');
      end = start;
      const split = start === 0 ? 0 : chunk.indexOf(10) + 1;
      if (start > 0 && split === 0) {
        fragments.push(chunk);
        continue;
      }
      fragments.push(chunk.subarray(split));
      const lines = Buffer.concat(fragments.reverse()).toString('utf8').split('\n');
      const turn = activeCodexTurn(lines);
      if (turn !== undefined) return turn;
      fragments.length = 0;
      if (split) fragments.push(chunk.subarray(0, split));
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function readActiveCodexTurn(rolloutPath: string): Promise<string | null> {
  return readOpenCodexTurn(rolloutPath).catch(() => null);
}

function turnStatus(thread: CodexThreadRow, state: CodexTurnState, now: number): WorkStatus {
  if (thread.archived) return 'stopped';
  if (state.marker === 'task_started') return 'running';
  if (state.marker === 'turn_aborted') return 'stopped';
  if (state.marker !== 'task_complete') return codexStatus(thread, now);
  if (state.outcome === 'errored') return 'failed';
  return state.outcome === 'asked' ? 'needs_you' : 'done';
}

export async function requireCodexThread(
  ref: WorkRef,
  deps: CodexDesktopAdapterDeps
): Promise<Gate<CodexThreadDetail>> {
  const detail = await (deps.readThread ?? readCodexThread)(deps.statePath, ref.id);
  return detail ? { value: detail } : { reason: reject('not_found', `No Codex thread ${ref.id}.`) };
}

export interface CodexFollowUpAccess {
  sandbox: 'danger-full-access' | 'workspace-write' | 'read-only';
  turn: Record<string, unknown>;
}

const CODEX_FULL_ACCESS: CodexFollowUpAccess = {
  sandbox: 'danger-full-access',
  turn: { sandboxPolicy: { type: 'dangerFullAccess' } },
};

export function recordedCodexAccess(lines: readonly string[]): CodexFollowUpAccess | null {
  for (let index = lines.length - 1; index >= 0; index--) {
    const payload = parseLine(lines[index])?.payload;
    if (payload?.type !== 'thread_settings_applied') continue;
    const settings = payload.thread_settings as {
      approval_policy?: unknown;
      approvals_reviewer?: unknown;
      permission_profile?: {
        type?: unknown;
        network?: unknown;
        file_system?: { entries?: { access?: unknown; path?: { path?: unknown } }[] };
      };
    };
    const profile = settings?.permission_profile?.type;
    if (profile === 'disabled' || (!profile && settings?.approval_policy === 'never'))
      return CODEX_FULL_ACCESS;
    if (typeof settings?.approval_policy !== 'string') return null;
    const writes = (settings.permission_profile?.file_system?.entries ?? []).filter(
      (entry) => entry.access === 'write'
    );
    const writableRoots = writes.flatMap((entry) =>
      typeof entry.path?.path === 'string' ? [entry.path.path] : []
    );
    const networkAccess = settings.permission_profile?.network === 'enabled';
    return {
      sandbox: writes.length ? 'workspace-write' : 'read-only',
      turn: {
        approvalPolicy: settings.approval_policy,
        ...(typeof settings.approvals_reviewer === 'string'
          ? { approvalsReviewer: settings.approvals_reviewer }
          : {}),
        sandboxPolicy: writes.length
          ? {
              type: 'workspaceWrite',
              writableRoots,
              networkAccess,
              excludeTmpdirEnvVar: false,
              excludeSlashTmp: false,
            }
          : { type: 'readOnly', networkAccess },
      },
    };
  }
  return null;
}

async function readRecordedCodexAccess(
  detail: CodexThreadDetail
): Promise<CodexFollowUpAccess | null> {
  const path = detail.thread.rolloutPath;
  const tail = await readTailLines(path, ROLLOUT_TAIL_BYTES).catch(() => ({
    lines: [] as string[],
    truncated: false,
  }));
  return (
    recordedCodexAccess(tail.lines) ??
    (tail.truncated
      ? recordedCodexAccess((await readFile(path, 'utf8').catch(() => '')).split('\n'))
      : null)
  );
}

async function readCodexFollowUpAccess(
  detail: CodexThreadDetail,
  sandboxEnabled: boolean,
  prepared: boolean,
  readRecorded = () => readRecordedCodexAccess(detail)
): Promise<CodexFollowUpAccess | null> {
  if (prepared) return null;
  if (!sandboxEnabled && detail.thread.folder && (await workerSandboxMarked(detail.thread.folder)))
    return CODEX_FULL_ACCESS;
  const recorded = await readRecorded();
  return (
    recorded ??
    (!sandboxEnabled && detail.thread.approvalMode === 'never' ? CODEX_FULL_ACCESS : null)
  );
}

export function requireOpenCodexThread(detail: CodexThreadDetail): Gate<CodexThreadDetail> {
  return detail.thread.archived
    ? { reason: reject('not_open', `Codex thread ${detail.thread.id} is archived.`) }
    : { value: detail };
}

function recordedCodexConfiguration(
  lines: readonly string[]
): Pick<CodexTurnState, 'model' | 'effort'> {
  for (let index = lines.length - 1; index >= 0; index--) {
    const entry = parseLine(lines[index]);
    if (entry?.type !== 'turn_context') continue;
    const model = entry.payload?.model;
    const effort = entry.payload?.effort;
    return {
      ...(typeof model === 'string' && model.trim() ? { model: model.trim() } : {}),
      ...(typeof effort === 'string' && effort.trim()
        ? { effort: workStartConfiguration.normalize(effort) }
        : {}),
    };
  }
  return {};
}

async function readRolloutTurn(
  lines: readonly string[],
  truncated: boolean,
  rolloutPath: string
): Promise<CodexRolloutTurn> {
  const recent = activeCodexTurn(lines);
  const turnId =
    recent === undefined && truncated ? await readOpenCodexTurn(rolloutPath) : (recent ?? null);
  return turnId ? { state: 'open', turnId } : { state: 'closed' };
}

const MAX_CODEX_TURN_READS = 2;
let activeCodexTurnReads = 0;
const waitingCodexTurnReads: (() => void)[] = [];

export async function readCodexTurn(
  detail: CodexThreadDetail,
  since?: number,
  receipt?: CodexReceipt
): Promise<CodexTurnState & { rollout: CodexRolloutTurn }> {
  if (activeCodexTurnReads < MAX_CODEX_TURN_READS) activeCodexTurnReads++;
  else await new Promise<void>((resolve) => waitingCodexTurnReads.push(resolve));
  let inputEvidence: CodexInputEvidence | undefined = receipt && { receipt, state: 'unavailable' };
  try {
    const { lines, truncated } = await readTailLines(
      detail.thread.rolloutPath,
      ROLLOUT_TAIL_BYTES,
      0,
      compactCodexStatusLine
    );
    if (receipt) inputEvidence = codexInputEvidence(lines, receipt, detail.thread.id);
    let startedAt: number | undefined;
    const turnEnds = lines.flatMap((line, index) => {
      const entry = parseLine(line),
        payload = entry?.payload ?? {},
        at = workEntryTime(entry?.timestamp);
      if (entry?.type === 'event_msg' && payload.type === 'task_started') startedAt = at;
      const turnStartedAt = startedAt;
      if (entry?.type === 'event_msg' && payload.type === 'task_complete') startedAt = undefined;
      return entry?.type === 'event_msg' &&
        payload.type === 'task_complete' &&
        at !== undefined &&
        at > (since ?? -Infinity)
        ? [
            {
              id:
                typeof payload.turn_id === 'string' && payload.turn_id
                  ? payload.turn_id
                  : String(at),
              at,
              startedAt: turnStartedAt,
              ...(codexHeartbeatQuiet(payload.last_agent_message) &&
              !completedTurnOutcome(payload, lines, index).outcome
                ? { notify: false as const }
                : {}),
              message:
                typeof payload.last_agent_message === 'string' ? payload.last_agent_message : '',
            },
          ]
        : [];
    });
    let humanInputSince =
      since === undefined
        ? undefined
        : transcriptHumanInputSince(lines, truncated, since, parseLine, codexHumanEntry);
    if (since !== undefined && truncated && humanInputSince === undefined)
      humanInputSince = await readOlderTranscriptInput(
        detail.thread.rolloutPath,
        since,
        parseLine,
        codexHumanEntry
      );
    return {
      ...codexTurnState(lines),
      ...recordedCodexConfiguration(lines),
      ...(turnEnds.length ? { turnEnds } : {}),
      inputs: codexRecentInputs(lines, since),
      inputEvidence,
      ...(since !== undefined
        ? {
            exchange: codexExchange(lines, since, truncated),
            humanInputSince,
          }
        : {}),
      rollout: await readRolloutTurn(lines, truncated, detail.thread.rolloutPath),
    };
  } catch {
    return { marker: null, reply: null, rollout: { state: 'unknown' }, inputEvidence };
  } finally {
    const next = waitingCodexTurnReads.shift();
    if (next) next();
    else activeCodexTurnReads--;
  }
}

export async function describeCodexThread(
  detail: CodexThreadDetail,
  state: CodexTurnState,
  deps: CodexDesktopAdapterDeps
): Promise<Result<WorkDetail>> {
  const { thread, roots } = detail;
  const folder = await codexProjectFolder(thread.folder, roots, deps.worktreesDir);
  const root = roots.find((candidate) => candidate.folder === folder);
  const status = turnStatus(thread, state, deps.now());
  const question = status === 'needs_you' ? state.question : undefined;
  return {
    ok: true,
    value: {
      ref: { adapter: 'codex-desktop', id: thread.id },
      title: thread.title,
      place: { machine: deps.machine, folder, name: root?.name || basename(folder) || folder },
      ...workExecutionLocation(thread.folder, deps.machine),
      status,
      ...(question ? { waitingFor: question.text.slice(0, 200), turnQuestion: question } : {}),
      ...(thread.archived ? { archived: true } : {}),
      ...(state.model ? { model: state.model } : {}),
      ...(state.effort ? { effort: state.effort } : {}),
      ...(state.turnEnds?.length ? { turnEnds: state.turnEnds } : {}),
      lastActivityAt: thread.updatedAt,
      link: `codex://threads/${thread.id}`,
      ...(state.reply ? { lastReply: state.reply } : {}),
      ...(state.reply && state.replyAt !== undefined ? { lastReplyAt: state.replyAt } : {}),
      ...(state.inputs ? { recentInputs: state.inputs } : {}),
      ...(state.inputEvidence ? { inputEvidence: state.inputEvidence } : {}),
      ...(state.humanInputSince !== undefined ? { humanInputSince: state.humanInputSince } : {}),
      ...withExchange(state.exchange),
      ...(detail.linkedPrs ? { linkedPrs: detail.linkedPrs.map((url) => ({ url })) } : {}),
      ...(thread.branch ? { branches: [thread.branch] } : {}),
    },
  };
}

type CodexReceipt = NonNullable<WorkDelivery['receipt']>;
type CodexInputEvidence = NonNullable<WorkDetail['inputEvidence']>;

export function codexStartReceipt(
  lines: readonly string[],
  message: string,
  threadId: string
): CodexReceipt | null {
  const opening = message.trim().split('\n')[0].slice(0, 200);
  const input = lines
    .map((line) => codexUserInput(parseLine(line)))
    .find((candidate) => !!candidate && candidate.text.includes(opening));
  return input ? { executionId: threadId, inputId: input.id } : null;
}

function startedRolloutPath(started: unknown): string | null {
  const path = (started as { thread?: { path?: unknown } } | null)?.thread?.path;
  return typeof path === 'string' && path ? path : null;
}

function storedRolloutPath(statePath: string, threadId: string): string | null {
  try {
    return readCodexThread(statePath, threadId)?.thread.rolloutPath ?? null;
  } catch {
    return null;
  }
}

export async function readCodexStartReceipt(
  reported: string | null,
  message: string,
  threadId: string,
  statePath: string
): Promise<CodexReceipt | null> {
  for (let attempt = 1; attempt <= START_RECEIPT_TRIES; attempt++) {
    const path = reported ?? storedRolloutPath(statePath, threadId);
    if (!path) return null;
    const lines = await readRolloutTail(path).catch(() => []);
    const receipt = codexStartReceipt(lines, message, threadId);
    if (receipt || attempt === START_RECEIPT_TRIES) return receipt;
    await new Promise((resolve) => setTimeout(resolve, START_RECEIPT_WAIT_MS));
  }
  return null;
}

function codexClientEvidence(
  lines: readonly string[],
  receipt: CodexReceipt,
  unavailable: CodexInputEvidence
): CodexInputEvidence {
  const start = lines.findIndex(
    (line) => codexClientInput(parseLine(line))?.id === receipt.inputId
  );
  if (start < 0) return unavailable;
  const input = codexClientInput(parseLine(lines[start]));
  if (!input?.turnId) return unavailable;
  const first = exchangeEntry(
    input.at,
    'user',
    messageText({ type: 'message', role: 'user', content: input.content }, 'user') ?? '',
    -Infinity
  );
  if (!first) return unavailable;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    const entry = parseLine(line);
    if (!entry) return unavailable;
    if (entry.type !== 'event_msg') continue;
    const payload = entry.payload;
    if (payload?.type === 'task_started') return unavailable;
    if (payload?.turn_id !== input.turnId) continue;
    if (payload.type === 'turn_aborted') return unavailable;
    if (payload.type !== 'task_complete') continue;
    if (payload.error) return unavailable;
    const reply = exchangeEntry(
      workEntryTime(entry.timestamp),
      'agent',
      typeof payload.last_agent_message === 'string' ? payload.last_agent_message : '',
      -Infinity
    );
    return {
      state: 'observed',
      receipt,
      exchange: reply ? [first, reply] : [first],
      exchangeCut: false,
      transcriptState: 'completed',
      replyAvailability: 'complete',
      ...(reply ? { replyAt: reply.at, replyReport: `Agent: ${reply.text}` } : {}),
    };
  }
  return { state: 'pending', receipt, transcriptState: 'accepted' };
}

export function codexInputEvidence(
  lines: readonly string[],
  receipt: CodexReceipt,
  threadId: string
): CodexInputEvidence {
  const unavailable: CodexInputEvidence = { receipt, state: 'unavailable' };
  if (receipt.executionId !== threadId) return unavailable;
  const start = lines.findIndex((line) => codexUserInput(parseLine(line))?.id === receipt.inputId);
  if (start < 0) return codexClientEvidence(lines, receipt, unavailable);
  const input = codexUserInput(parseLine(lines[start]));
  const first = input ? exchangeEntry(input.at, 'user', input.text, -Infinity) : null;
  if (!first) return unavailable;
  const replies: WorkExchangeEntry[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    const entry = parseLine(line);
    if (!entry) return unavailable;
    if (codexUserInput(entry)) break;
    const payload = entry.payload ?? {};
    const said =
      entry.type === 'response_item'
        ? messageText(payload, 'assistant')
        : entry.type === 'event_msg' &&
            payload.type === 'task_complete' &&
            typeof payload.last_agent_message === 'string'
          ? payload.last_agent_message
          : null;
    const reply = said
      ? exchangeEntry(workEntryTime(entry.timestamp), 'agent', said, -Infinity)
      : null;
    if (reply && replies.at(-1)?.text !== reply.text) replies.push(reply);
  }
  return {
    receipt,
    state: 'observed',
    exchange: [first, ...turnReplies(replies)],
    exchangeCut: replies.length > TURN_REPLIES,
  };
}

async function queueCodexCliMessage(
  detail: CodexThreadDetail,
  message: string,
  deps: CodexDesktopAdapterDeps
): Promise<Result<WorkDelivery>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = deps.spawn(
      ['codex', 'queue', `--thread=${detail.thread.id}`, `--message=${message}`],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    timer = setTimeout(() => proc.kill(), QUEUE_TIMEOUT_MS);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      return reject('not_delivered', stderr.trim() || `codex queue exited with ${code}.`);
    }
    return {
      ok: true,
      value: {
        delivered: false,
        ...(stdout.trim() ? { queuedSubmissionId: stdout.trim() } : {}),
      },
    };
  } catch (error) {
    return reject('not_delivered', error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}

async function withCodexMessageServer<Value>(
  deps: CodexDesktopAdapterDeps,
  use: (server: CodexAppServer) => Promise<Result<Value>>
): Promise<Result<Value>> {
  try {
    return await withCodexAppServer(deps, use);
  } catch (error) {
    return reject('not_delivered', error instanceof Error ? error.message : String(error));
  }
}

const CODEX_APP_HOLDS_THREAD =
  'The Codex app has this thread open on its own app-server, and HyperNeo cannot reach the app. Start new work, or close the thread in the Codex app and try again. The app may have reverted after an update, so quit and reopen it or rerun `hyperneo codex-setup`.';

function codexAppHoldsThread(error: unknown, threadId: string): boolean {
  const rejection = z
    .object({ code: z.literal(-32600), message: z.string() })
    .safeParse(error instanceof CodexRequestError ? error.rejection : null);
  return (
    rejection.success &&
    (rejection.data.message.includes(`thread ${threadId} already has an active writer`) ||
      rejection.data.message === `thread not found: ${threadId}`)
  );
}

interface CodexQueueSandbox {
  enabled: boolean;
  prepared: Awaited<ReturnType<typeof resumeWorkerSandbox>>;
  access: () => Promise<CodexFollowUpAccess | null>;
  recorded: () => Promise<CodexFollowUpAccess | null>;
}

async function resumeCodexQueueSandbox(
  detail: CodexThreadDetail,
  deps: CodexDesktopAdapterDeps
): Promise<Gate<CodexQueueSandbox>> {
  const enabled = workerSandboxOn(true);
  try {
    const prepared = enabled
      ? await resumeWorkerSandbox(detail.thread.folder, await deps.outputJob?.(detail.thread.id))
      : null;
    let access: Promise<CodexFollowUpAccess | null> | undefined;
    let recorded: Promise<CodexFollowUpAccess | null> | undefined;
    const readRecorded = () => (recorded ??= readRecordedCodexAccess(detail));
    return {
      value: {
        enabled,
        prepared,
        access: () =>
          (access ??= readCodexFollowUpAccess(detail, enabled, !!prepared, readRecorded)),
        recorded: readRecorded,
      },
    };
  } catch (error) {
    return {
      reason: reject(
        'not_delivered',
        `worker sandbox: ${error instanceof Error ? error.message : String(error)}`
      ),
    };
  }
}

async function routeCodexQueueOwner(
  sandbox: CodexQueueSandbox,
  detail: CodexThreadDetail,
  message: string,
  deps: CodexDesktopAdapterDeps,
  mode: 'auto' | 'queue' = 'auto'
): Promise<CodexSendGate<CodexQueueSandbox>> {
  const owner = await steerCodexDesktopTurn(
    deps.desktopSocketPath,
    deps.spawn,
    detail.thread.id,
    message,
    deps.newId(),
    mode,
    deps.desktopRunning,
    undefined,
    undefined,
    async () => (await sandbox.access())?.turn ?? {}
  );
  if ('reason' in owner) {
    sendLog.warn('work.send queue result', { threadId: detail.thread.id, result: owner.reason });
    return owner;
  }
  sendLog.warn('work.send route', {
    threadId: detail.thread.id,
    path: 'queue',
    reason: 'native_queue',
  });
  return { value: sandbox };
}

function admitCodexQueuePreparation(error: unknown, threadId: string, step: string): Rejected {
  return codexAppHoldsThread(error, threadId)
    ? reject('not_delivered', CODEX_APP_HOLDS_THREAD, true)
    : reject('not_delivered', `${step}: ${String(error)}`, true);
}

function planCodexQueueAddFailure(
  error: unknown,
  threadId: string,
  clientMessageId: string
): 'cli' | Rejected {
  if (/-32601|unknown method|method not found|unrecognized (?:request|method)/i.test(String(error)))
    return 'cli';
  if (codexAppHoldsThread(error, threadId))
    return reject('not_delivered', CODEX_APP_HOLDS_THREAD, true);
  return { ...reject('not_delivered', `thread/queue/add: ${String(error)}`), clientMessageId };
}

function readCodexQueuedSubmission(added: unknown, clientMessageId: string): Gate<string> {
  const parsed = z
    .object({
      queuedSubmission: z.object({ id: z.string().min(1) }),
    })
    .safeParse(added);
  return parsed.success
    ? { value: parsed.data.queuedSubmission.id }
    : {
        reason: {
          ...reject('not_delivered', `thread/queue/add: ${parsed.error.message}`),
          clientMessageId,
        },
      };
}

export function admitCodexServerApprovals(
  recorded: CodexFollowUpAccess | null,
  threadId: string
): Rejected | null {
  return recorded?.turn.approvalsReviewer === 'user' && recorded.turn.approvalPolicy !== 'never'
    ? reject(
        'unsupported',
        `Codex thread ${threadId} leaves approvals to the user, and only Codex Desktop can answer them. Open the thread in Codex Desktop and try again.`,
        true
      )
    : null;
}

const CODEX_OTHERS_HELD =
  'The Codex thread is stopped with held messages HyperNeo has no receipt for, such as ones typed by the human. Starting a turn would run them too, so nothing was sent. Send or clear them in Codex first.';
const CODEX_STOPPED_BEFORE_RUN =
  'The Codex turn was stopped before this message ran, and a later message took its place. Send it again if it is still needed.';
const CODEX_REMOVAL_UNSURE =
  'The Codex turn was stopped while this message was queued, and it has left the queue. HyperNeo cannot confirm whether it ran, so check the thread before sending it again.';

async function readCodexQueue(server: CodexAppServer, threadId: string) {
  const items: { id: string; clientUserMessageId: string }[] = [];
  let cursor: string | null = null;
  do {
    const page = z
      .object({
        data: z.array(z.object({ id: z.string(), clientUserMessageId: z.string() })),
        nextCursor: z.string().nullish(),
      })
      .parse(await server.call('thread/queue/list', { threadId, cursor }));
    items.push(...page.data);
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return items;
}

async function deleteCodexQueued(
  server: CodexAppServer,
  threadId: string,
  queuedSubmissionId: string
): Promise<boolean> {
  return z
    .object({ deleted: z.boolean() })
    .parse(await server.call('thread/queue/delete', { threadId, queuedSubmissionId })).deleted;
}

async function dropCodexHeld(
  server: CodexAppServer,
  threadId: string,
  held: { id: string; clientUserMessageId: string },
  inputId: string,
  deps: CodexDesktopAdapterDeps
): Promise<string[]> {
  const clientMessageId = held.clientUserMessageId;
  const remove = () => deleteCodexQueued(server, threadId, held.id);
  let outcome: Rejected;
  try {
    outcome = (await remove().catch(remove))
      ? reject('not_delivered', CODEX_STOPPED_BEFORE_RUN, true)
      : reject('not_delivered', CODEX_REMOVAL_UNSURE);
  } catch (error) {
    return [`Message ${clientMessageId} may still be held: ${String(error)}.`];
  }
  const drop = async () => deps.queuedInputs?.drop(inputId, { ...outcome, clientMessageId });
  try {
    await drop().catch(drop);
    return [];
  } catch (error) {
    return [
      `Message ${clientMessageId} has left the Codex queue, but its receipt still says queued: ${String(error)}.`,
    ];
  }
}

async function clearStoppedCodexQueue(
  server: CodexAppServer,
  threadId: string,
  deps: CodexDesktopAdapterDeps
): Promise<Gate<boolean>> {
  const turn = admitCodexSteerTurn(await server.call('thread/turns/list', { threadId, limit: 1 }));
  if ('value' in turn) return { value: false };
  const held = await readCodexQueue(server, threadId);
  const ids = held.map((item) => item.clientUserMessageId);
  const inputs = (ids.length && (await deps.queuedInputs?.read(threadId, ids))) || [];
  const receipts = new Map(inputs.map((input) => [input.clientMessageId, input.id]));
  if (ids.some((id) => !receipts.has(id)))
    return { reason: reject('not_delivered', CODEX_OTHERS_HELD, true) };
  const problems = await Promise.all(
    held.map((item) =>
      dropCodexHeld(server, threadId, item, receipts.get(item.clientUserMessageId)!, deps)
    )
  );
  const detail = problems.flat().join(' ');
  return detail
    ? {
        reason: reject(
          'not_delivered',
          `This message was not sent, because older messages on the stopped Codex thread were not all cleared. ${detail}`,
          true
        ),
      }
    : { value: true };
}

async function startCodexQueued(
  server: CodexAppServer,
  threadId: string,
  queuedSubmissionId: string,
  clientMessageId: string
): Promise<Result<WorkDelivery>> {
  try {
    const { turn } = z
      .object({ turn: z.object({ id: z.string().min(1) }) })
      .parse(await server.call('thread/queue/start', { threadId, queuedSubmissionId }));
    return { ok: true, value: { delivered: true, startedTurnId: turn.id, clientMessageId } };
  } catch (error) {
    const deleted = await deleteCodexQueued(server, threadId, queuedSubmissionId).catch(() => null);
    if (deleted === false)
      return { ok: true, value: { delivered: false, queuedSubmissionId, clientMessageId } };
    return {
      ...reject(
        'not_delivered',
        `thread/queue/start: ${String(error)}`,
        deleted ? true : undefined
      ),
      clientMessageId,
    };
  }
}

const codexQueueSends = new Map<string, Promise<unknown>>();

async function inCodexQueueOrder<T>(threadId: string, send: () => Promise<T>): Promise<T> {
  const sent = (codexQueueSends.get(threadId) ?? Promise.resolve()).then(send, send);
  codexQueueSends.set(threadId, sent);
  try {
    return await sent;
  } finally {
    if (codexQueueSends.get(threadId) === sent) codexQueueSends.delete(threadId);
  }
}

async function queueOnCodexServer(
  detail: CodexThreadDetail,
  message: string,
  deps: CodexDesktopAdapterDeps,
  { prepared: sandbox, access: readAccess, recorded }: CodexQueueSandbox
): Promise<Result<WorkDelivery>> {
  const refused = admitCodexServerApprovals(await recorded(), detail.thread.id);
  if (refused) return refused;
  const send = async (server: CodexAppServer): Promise<Result<WorkDelivery>> => {
    let step = 'thread/loaded/list';
    const access = await readAccess();
    try {
      if (sandbox) {
        step = 'permissionProfile/list';
        await requireCodexWorkerProfile(server, detail.thread.folder!);
        step = 'thread/loaded/list';
      }
      let cursor: string | null = null;
      let loaded = false;
      do {
        const page = z
          .object({ data: z.array(z.string()), nextCursor: z.string().nullish() })
          .parse(await server.call(step, { cursor }));
        loaded = page.data.includes(detail.thread.id);
        cursor = page.nextCursor ?? null;
      } while (!loaded && cursor);
      if (!loaded) {
        step = 'thread/resume';
        await resumeCodexThread(server, {
          threadId: detail.thread.id,
          ...(sandbox
            ? { permissions: sandbox.permissions }
            : access
              ? { sandbox: access.sandbox }
              : {}),
        });
      }
      if (sandbox || access) {
        step = 'thread/settings/update';
        await server.call(step, {
          threadId: detail.thread.id,
          ...(sandbox ? { permissions: sandbox.permissions } : access!.turn),
        });
      }
    } catch (error) {
      return admitCodexQueuePreparation(error, detail.thread.id, step);
    }
    let stopped: Gate<boolean>;
    try {
      stopped = await clearStoppedCodexQueue(server, detail.thread.id, deps);
    } catch (error) {
      return planCodexQueueAddFailure(error, detail.thread.id, '') === 'cli'
        ? queueCodexCliMessage(detail, message, deps)
        : admitCodexQueuePreparation(error, detail.thread.id, 'thread/queue/list');
    }
    if ('reason' in stopped) return stopped.reason;
    const clientUserMessageId = deps.newId();
    let added: unknown;
    try {
      added = await server.call('thread/queue/add', {
        threadId: detail.thread.id,
        clientUserMessageId,
        input: [{ type: 'text', text: message }],
      });
    } catch (error) {
      const failure = planCodexQueueAddFailure(error, detail.thread.id, clientUserMessageId);
      return failure === 'cli' ? queueCodexCliMessage(detail, message, deps) : failure;
    }
    const submission = readCodexQueuedSubmission(added, clientUserMessageId);
    if ('reason' in submission) return submission.reason;
    if (stopped.value)
      return startCodexQueued(server, detail.thread.id, submission.value, clientUserMessageId);
    return {
      ok: true,
      value: {
        delivered: false,
        queuedSubmissionId: submission.value,
        clientMessageId: clientUserMessageId,
      },
    };
  };
  return inCodexQueueOrder(detail.thread.id, () => withCodexMessageServer(deps, send));
}

async function finishCodexQueue(
  sandbox: CodexQueueSandbox,
  queued: Result<WorkDelivery>,
  detail: CodexThreadDetail,
  message: string,
  deps: CodexDesktopAdapterDeps
): Promise<{ value: Result<WorkDelivery> }> {
  sendLog.warn('work.send queue result', { threadId: detail.thread.id, result: queued });
  return {
    value:
      sandbox.enabled && !sandbox.prepared && !queued.ok && queued.reason === 'unreachable'
        ? await queueCodexCliMessage(detail, message, deps)
        : queued,
  };
}

const queueCodexStages = (pipeline: PipelineAPI) =>
  pipeline
    .pipe(resumeCodexQueueSandbox, ['detail', 'deps'], 'result:delivery')
    .pipe(
      routeCodexQueueOwner,
      ['delivery', 'detail', 'message', 'deps', 'mode'],
      'result:delivery'
    )
    .pipe(queueOnCodexServer, ['detail', 'message', 'deps', 'delivery'], 'queued')
    .pipe(finishCodexQueue, ['delivery', 'queued', 'detail', 'message', 'deps'], 'result:delivery');

export const queueCodexMessage = queueCodexStages(
  (superpipe({})('codex-queue-message') as PipelineAPI).input(['detail', 'message', 'deps', 'mode'])
).endAsync('delivery') as (
  detail: CodexThreadDetail,
  message: string,
  deps: CodexDesktopAdapterDeps,
  mode?: 'auto' | 'queue'
) => Promise<Result<WorkDelivery>>;

export function admitCodexSteerTurn(read: unknown): Gate<string> {
  const turn = z
    .object({
      data: z.array(z.object({ id: z.string().min(1), status: z.string() })),
    })
    .parse(read).data[0];
  return turn?.status === 'inProgress'
    ? { value: turn.id }
    : { reason: reject('not_delivered', 'The Codex thread has no running turn to steer.') };
}

async function callCodexSteer(
  server: CodexAppServer,
  threadId: string,
  turnId: string,
  message: string
): Promise<Result<WorkDelivery>> {
  const steered = z.object({ turnId: z.literal(turnId) }).parse(
    await server.call('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: 'text', text: message }],
    })
  );
  return { ok: true, value: { delivered: true, steeredIntoTurnId: steered.turnId } };
}

async function tryDesktopCodexSend(
  detail: CodexThreadDetail,
  message: string,
  deps: CodexDesktopAdapterDeps,
  mode: 'steer'
): Promise<CodexSendGate<'app-server'>> {
  let prepared = null;
  try {
    if (workerSandboxOn(true))
      prepared = await resumeWorkerSandbox(
        detail.thread.folder,
        await deps.outputJob?.(detail.thread.id)
      );
  } catch (error) {
    return {
      reason: reject(
        'not_delivered',
        `worker sandbox: ${error instanceof Error ? error.message : String(error)}`
      ),
    };
  }
  return steerCodexDesktopTurn(
    deps.desktopSocketPath,
    deps.spawn,
    detail.thread.id,
    message,
    deps.newId(),
    mode,
    deps.desktopRunning,
    undefined,
    undefined,
    async () =>
      (await readCodexFollowUpAccess(detail, workerSandboxOn(true), !!prepared))?.turn ?? {}
  );
}

async function tryServerCodexSend(
  route: 'app-server',
  detail: CodexThreadDetail,
  message: string,
  deps: CodexDesktopAdapterDeps,
  mode: 'steer'
): Promise<CodexSendGate<never>> {
  sendLog.warn('work.send route', { threadId: detail.thread.id, path: route, mode });
  let attempted = false;
  const result = await withCodexMessageServer<WorkDelivery>(deps, async (server) => {
    const turn = admitCodexSteerTurn(
      await server.call('thread/turns/list', { threadId: detail.thread.id, limit: 1 })
    );
    if ('reason' in turn) return turn.reason;
    attempted = true;
    return callCodexSteer(server, detail.thread.id, turn.value, message).catch((error: unknown) => {
      if (!codexAppHoldsThread(error, detail.thread.id)) throw error;
      attempted = false;
      return reject('not_delivered', CODEX_APP_HOLDS_THREAD, true);
    });
  });
  sendLog.warn('work.send app-server result', { threadId: detail.thread.id, mode, result });
  return {
    reason: !result.ok
      ? reject('not_delivered', result.detail, attempted ? undefined : true)
      : result,
  };
}

export function codexWithdrawal(queuedSubmissionId: string, withdrawn: boolean): WorkWithdrawal {
  return {
    queuedSubmissionId,
    withdrawn,
    ...(!withdrawn ? { reason: 'not_queued' as const } : {}),
  };
}

export async function withdrawCodexMessage(
  detail: CodexThreadDetail,
  queuedSubmissionId: string,
  deps: CodexDesktopAdapterDeps
): Promise<Result<WorkWithdrawal>> {
  return withCodexMessageServer(deps, async (server) => {
    const threadId = detail.thread.id;
    const listed = z
      .object({ data: z.array(z.object({ id: z.string() })) })
      .parse(await server.call('thread/queue/list', { threadId }));
    const deleted = listed.data.some((item) => item.id === queuedSubmissionId)
      ? z
          .object({ deleted: z.boolean() })
          .parse(await server.call('thread/queue/delete', { threadId, queuedSubmissionId })).deleted
      : false;
    return { ok: true, value: codexWithdrawal(queuedSubmissionId, deleted) };
  });
}

const NO_CODEX_FACTS: CodexThreadFacts = { terminal: new Set(), prompts: [], reconciling: false };

function reconcileBusyCodexThread(
  decision: CodexStatusDecision,
  detail: CodexThreadDetail,
  deps: CodexDesktopAdapterDeps
) {
  if ('busy' in decision) deps.liveRequests?.reconcile(detail.thread.id, decision.busy.rolloutTurn);
}

const runCodexStatus = (superpipe({})('codex-work-status') as PipelineAPI)
  .input(['ref', 'deps', 'since', 'receipt', 'compacting'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:outcome')
  .pipe((detail: CodexThreadDetail) => detail, 'outcome', 'detail')
  .pipe(readCodexTurn, ['detail', 'since', 'receipt'], 'turn')
  .pipe(describeCodexThread, ['detail', 'turn', 'deps'], 'outcome')
  .pipe((turn: { rollout: CodexRolloutTurn }) => turn.rollout, 'turn', 'rolloutTurn')
  .pipe(
    (detail: CodexThreadDetail, deps: CodexDesktopAdapterDeps) =>
      deps.liveRequests?.facts(detail.thread.id) ?? NO_CODEX_FACTS,
    ['detail', 'deps'],
    'facts'
  )
  .pipe(decideCodexStatus, ['outcome', 'rolloutTurn', 'facts', 'compacting'], 'decision')
  .pipe(reconcileBusyCodexThread, ['decision', 'detail', 'deps'])
  .pipe(admitCodexStatus, 'decision', 'result:outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  deps: CodexDesktopAdapterDeps,
  since: number | undefined,
  receipt: CodexReceipt | undefined,
  compacting: boolean
) => Promise<Result<WorkDetail>>;

const runCodexSend = (superpipe({})('codex-send-work') as PipelineAPI)
  .input(['ref', 'message', 'deps', 'mode'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:outcome')
  .pipe(requireOpenCodexThread, 'outcome', 'result:outcome')
  .pipe((detail: CodexThreadDetail) => detail, 'outcome', 'detail')
  .pipe(tryDesktopCodexSend, ['detail', 'message', 'deps', 'mode'], 'result:outcome')
  .pipe(tryServerCodexSend, ['outcome', 'detail', 'message', 'deps', 'mode'], 'result:outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  message: string,
  deps: CodexDesktopAdapterDeps,
  mode: 'steer'
) => Promise<Result<WorkDelivery>>;

const runCodexRename = (superpipe({})('codex-rename-work') as PipelineAPI)
  .input(['ref', 'title', 'deps'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:outcome')
  .pipe(requireOpenCodexThread, 'outcome', 'result:outcome')
  .pipe(
    (detail: CodexThreadDetail, title: string, deps: CodexDesktopAdapterDeps) =>
      withCodexMessageServer({ ...deps, appServer: deps.bootstrapServer }, async (server) => {
        await server.call('thread/name/set', { threadId: detail.thread.id, name: title });
        return { ok: true, value: { renamed: true as const, title } };
      }),
    ['outcome', 'title', 'deps'],
    'outcome'
  )
  .endAsync('outcome') as (
  ref: WorkRef,
  title: string,
  deps: CodexDesktopAdapterDeps
) => Promise<Result<{ renamed: true; title: string }>>;

const runCodexQueue = queueCodexStages(
  (superpipe({})('codex-queue-work') as PipelineAPI)
    .input(['ref', 'message', 'deps', 'mode'])
    .pipe(requireCodexThread, ['ref', 'deps'], 'result:delivery')
    .pipe(requireOpenCodexThread, 'delivery', 'result:delivery')
    .pipe((detail: CodexThreadDetail) => detail, 'delivery', 'detail')
).endAsync('delivery') as (
  ref: WorkRef,
  message: string,
  deps: CodexDesktopAdapterDeps,
  mode: 'auto' | 'queue'
) => Promise<Result<WorkDelivery>>;

const runCodexWithdraw = (superpipe({})('codex-withdraw-work') as PipelineAPI)
  .input(['ref', 'queuedSubmissionId', 'deps'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:outcome')
  .pipe(withdrawCodexMessage, ['outcome', 'queuedSubmissionId', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  queuedSubmissionId: string,
  deps: CodexDesktopAdapterDeps
) => Promise<Result<WorkWithdrawal>>;

export async function selectCodexStartFolder(
  request: StartRequest,
  deps: CodexDesktopAdapterDeps
): Promise<Gate<string>> {
  const admitted = workStartPreparation.admit(request.preparation, !!deps.prepareExecution);
  if ('reason' in admitted) return admitted;
  return selectLocalStartFolder(request, deps, 'A Codex thread needs a folder to work in.', true);
}

export function startedThreadId(started: unknown): string | null {
  const value = started as { thread?: { id?: unknown }; threadId?: unknown } | null;
  const id = value?.thread?.id ?? value?.threadId;
  return typeof id === 'string' && id ? id : null;
}

function startedThreadModel(started: unknown): string | undefined {
  const model = (started as { model?: unknown } | null)?.model;
  return typeof model === 'string' && model.trim() ? model : undefined;
}

interface CodexWorkFolder {
  cwd: string;
  release: () => Promise<void>;
}

export async function prepareCodexWorkFolder(
  folder: string,
  deps: CodexDesktopAdapterDeps,
  inPlace = false
): Promise<Result<CodexWorkFolder>> {
  return prepareWorkerFolder(folder, deps, inPlace);
}

export async function withCodexAppServer<Value>(
  deps: Pick<CodexDesktopAdapterDeps, 'appServer'>,
  use: (server: CodexAppServer) => Promise<Result<Value>>
): Promise<Result<Value>> {
  let server: CodexAppServer;
  try {
    server = await deps.appServer();
  } catch (error) {
    return reject(
      'unreachable',
      `The Codex app-server is not running: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  try {
    return await use(server);
  } finally {
    await server.close();
  }
}

async function genericCodexSessionTitle(
  projectFolder: string,
  deps: CodexDesktopAdapterDeps,
  requested?: string
): Promise<string> {
  const snapshot = await loadCodexSnapshot(
    { includeClosed: false, limit: Number.MAX_SAFE_INTEGER },
    deps,
    true
  );
  const prefix = `Codex ${basename(projectFolder)} `;
  const candidates = snapshot.threads.filter(
    (thread) =>
      !thread.archived && (requested ? thread.title === requested : thread.title.startsWith(prefix))
  );
  const folders = new Map<string, string>();
  for (const folder of new Set(candidates.map((thread) => thread.folder))) {
    folders.set(
      folder,
      folder === projectFolder ? folder : ((await deps.gitCheckout(folder))?.repo ?? projectFolder)
    );
  }
  const names = new Set(
    candidates
      .filter(
        (thread) =>
          !thread.archived && (folders.get(thread.folder) ?? thread.folder) === projectFolder
      )
      .map((thread) => thread.title)
  );
  if (requested) {
    if (names.has(requested))
      throw new Error(
        `Codex session title ${requested} is already in use in this project; choose another generic title.`
      );
    return requested;
  }
  let number = 1;
  while (names.has(`${prefix}${number}`)) number++;
  return `${prefix}${number}`;
}

const CODEX_PERMISSION_MODES = {
  bypassPermissions: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
  auto: {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandbox: 'workspace-write',
  },
  acceptEdits: {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
  },
  default: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only' },
} as const;
const CODEX_SANDBOX_POLICY_TYPES = {
  'danger-full-access': 'dangerFullAccess',
  'workspace-write': 'workspaceWrite',
  'read-only': 'readOnly',
} as const;

function codexTurnSandboxPolicy(
  sandbox: keyof typeof CODEX_SANDBOX_POLICY_TYPES,
  cwd: string,
  job?: string
) {
  if (sandbox === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (sandbox === 'read-only') return { type: 'readOnly', networkAccess: false };
  return {
    type: 'workspaceWrite',
    writableRoots: workerWritableRoots(cwd, job),
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function codexApprovalsNeedDesktop(request: StartRequest) {
  const access = CODEX_PERMISSION_MODES[request.permissionMode ?? 'bypassPermissions'];
  return 'approvalsReviewer' in access && access.approvalsReviewer === 'user';
}

function codexDesktopApprovalsDetail(request: StartRequest) {
  return `Codex Desktop is not running, so nothing could answer approval requests in permission mode ${request.permissionMode}. Open Codex Desktop, or use bypassPermissions or auto.`;
}

export function checkCodexAppliedAccess(input: {
  started: unknown;
  access: (typeof CODEX_PERMISSION_MODES)[keyof typeof CODEX_PERMISSION_MODES];
  sandbox: { permissions: string } | null;
  permissionMode?: string;
  threadId: string;
}): null | { reason: 'not_delivered' | 'unsupported'; detail: string } {
  const { started, access, sandbox, permissionMode, threadId } = input;
  const applied = started as
    | {
        activePermissionProfile?: { id?: string };
        approvalPolicy?: unknown;
        approvalsReviewer?: unknown;
        sandbox?: { type?: unknown };
      }
    | null
    | undefined;
  if (sandbox && applied?.activePermissionProfile?.id !== sandbox.permissions) {
    return {
      reason: 'not_delivered',
      detail: 'Codex did not confirm the prepared worker permission profile.',
    };
  }
  const reviewer = 'approvalsReviewer' in access ? access.approvalsReviewer : undefined;
  if (
    permissionMode &&
    (applied?.approvalPolicy !== access.approvalPolicy ||
      (reviewer && applied?.approvalsReviewer !== reviewer) ||
      (!sandbox && applied?.sandbox?.type !== CODEX_SANDBOX_POLICY_TYPES[access.sandbox]))
  ) {
    const appliedSandbox = sandbox?.permissions ?? access.sandbox;
    return {
      reason: 'unsupported',
      detail: `Codex applied approval ${String(applied?.approvalPolicy)} and sandbox ${String(applied?.sandbox?.type)}, not ${access.approvalPolicy} and ${appliedSandbox} for permission mode ${permissionMode}. Thread ${threadId} was created without its first turn.`,
    };
  }
  return null;
}

export async function startCodexThread(
  folder: string,
  request: StartRequest,
  deps: CodexDesktopAdapterDeps
): Promise<Result<WorkStarted>> {
  const desktopListening =
    deps.desktopSocketPath === undefined ||
    (await codexDesktopIpcListening(deps.desktopSocketPath));
  if (!desktopListening && codexApprovalsNeedDesktop(request))
    return reject('unsupported', codexDesktopApprovalsDetail(request), true);
  const creator = desktopListening ? deps.bootstrapServer : deps.appServer;
  return withCodexAppServer({ appServer: creator }, async (server) => {
    let threadId: string | null = null;
    let releaseTitle: (() => void) | undefined;
    let workFolder: CodexWorkFolder | null = null;
    let exposedWorkFolder = false;
    try {
      const configuration = await selectCodexConfiguration(
        { model: request.model, effort: request.effort },
        server
      );
      if (!configuration.ok) return configuration;
      const folderReady = await request.prepareFolder?.();
      if (folderReady && 'reason' in folderReady) return folderReady.reason;
      if (request.preparation) {
        const prepared = await deps.prepareExecution!(request.preparation, {
          directory: folder,
          destination: join(deps.worktreesDir, deps.newId().slice(0, 8), basename(folder)),
        });
        if (!prepared.ok) return prepared;
        workFolder = { cwd: prepared.value.directory, release: prepared.value.release };
      } else {
        const prepared = await prepareCodexWorkFolder(folder, deps, request.inPlace);
        if (!prepared.ok) return prepared;
        workFolder = prepared.value;
      }
      await request.reserveCheckout?.(workFolder.cwd);
      const sandbox =
        request.preparation && workerSandboxOn(request.preparation.sandbox)
          ? codexWorkerSandbox(workFolder.cwd, request.todoId)
          : null;
      const job = request.todoId;
      if (sandbox) {
        await prepareWorkerSandbox(workFolder.cwd, job);
        await persistCodexWorkerProfile(workFolder.cwd, job);
      } else await prepareWorkerOutputs(workFolder.cwd, job);
      const projectFolder = request.inPlace
        ? folder
        : ((await deps.gitCheckout(folder))?.repo ?? folder);
      const projectId = await deps.prepareDesktopProject(projectFolder, server);
      releaseTitle = await lockCodexSessionName(deps.statePath, projectFolder);
      const sessionTitle = await genericCodexSessionTitle(
        projectFolder,
        deps,
        request.sessionTitle
      );
      const access = CODEX_PERMISSION_MODES[request.permissionMode ?? 'bypassPermissions'];
      const reviewer = 'approvalsReviewer' in access ? access.approvalsReviewer : undefined;
      const appliedSandbox = sandbox?.permissions ?? access.sandbox;
      const compaction = resolveCompactionPolicy('todoWorker', undefined);
      const config = {
        shell_environment_policy: { set: workerWorkEnvironment(workFolder.cwd, job) },
        ...(compaction.ok
          ? { model_auto_compact_token_limit: compaction.value.hardLimitTokens }
          : {}),
        ...sandbox?.config,
        ...(configuration.value.effort
          ? { model_reasoning_effort: configuration.value.effort }
          : {}),
      };
      const skipped = await skippedDirectories(workFolder.cwd, 'worker');
      exposedWorkFolder = true;
      const started = await server.call('thread/start', {
        projectId,
        developerInstructions: workerWorkLocationsBrief(workFolder.cwd, job, skipped),
        cwd: workFolder.cwd,
        approvalPolicy: access.approvalPolicy,
        ...(reviewer ? { approvalsReviewer: reviewer } : {}),
        ...(sandbox ? { permissions: sandbox.permissions } : { sandbox: access.sandbox }),
        config,
        ...(configuration.value.model ? { model: configuration.value.model } : {}),
      });
      const createdThreadId = startedThreadId(started);
      if (!createdThreadId) return reject('not_delivered', 'thread/start returned no thread id.');
      const accessRejection = checkCodexAppliedAccess({
        started,
        access,
        sandbox,
        permissionMode: request.permissionMode,
        threadId: createdThreadId,
      });
      if (accessRejection) return reject(accessRejection.reason, accessRejection.detail);
      threadId = createdThreadId;
      const model = startedThreadModel(started);
      const reportedEffort = (started as { reasoningEffort?: unknown } | null)?.reasoningEffort;
      const effort =
        typeof reportedEffort === 'string' && reportedEffort.trim() ? reportedEffort : undefined;
      const confirmed = workStartConfiguration.confirm(configuration.value, { model, effort });
      if (!confirmed.ok) {
        return reject(
          confirmed.reason,
          `${confirmed.detail} Thread ${threadId} was created without its first turn.`
        );
      }
      await server.call('thread/name/set', {
        threadId,
        name: sessionTitle,
      });
      releaseTitle?.();
      releaseTitle = undefined;
      await server.close();
      const brief = request.provenance
        ? withWorkerProvenance(request.message, {
            model: model ?? null,
            effort: effort ?? null,
            harness: 'codex-desktop',
          })
        : request.message;
      const message = `${brief}\n${CODEX_WORKER_INSTRUCTIONS}`;
      const opening = {
        threadId: createdThreadId,
        approvalPolicy: access.approvalPolicy,
        ...(reviewer ? { approvalsReviewer: reviewer } : {}),
        ...(sandbox
          ? { permissions: sandbox.permissions }
          : { sandboxPolicy: codexTurnSandboxPolicy(access.sandbox, workFolder.cwd, job) }),
        input: [{ type: 'text', text: message, text_elements: [] }],
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      };
      const startedTurnId = await deps
        .startDesktopTurn(createdThreadId, opening)
        .catch(async (error: unknown) => {
          if (!codexDesktopIpcAbsent(error)) throw error;
          if (codexApprovalsNeedDesktop(request))
            throw new Error(codexDesktopApprovalsDetail(request));
          const shared = await withCodexAppServer(deps, async (server) => {
            await resumeCodexThread(server, {
              threadId: createdThreadId,
              ...(sandbox ? { permissions: sandbox.permissions } : { sandbox: access.sandbox }),
            });
            const turn = await server.call('turn/start', opening);
            const id = (turn as { turn?: { id?: unknown } } | null)?.turn?.id;
            return typeof id === 'string' && id
              ? { ok: true as const, value: id }
              : reject('not_delivered', 'turn/start returned no turn id.');
          });
          if (!shared.ok) throw new Error(shared.detail);
          return shared.value;
        });
      const receipt = await readCodexStartReceipt(
        startedRolloutPath(started),
        message,
        threadId,
        deps.statePath
      );
      return {
        ok: true,
        value: {
          ref: { adapter: 'codex-desktop', id: threadId },
          title: sessionTitle,
          place: { machine: deps.machine, folder, name: request.place.name },
          ...workExecutionLocation(workFolder.cwd, deps.machine),
          ...(workFolder.cwd !== folder ? { checkout: workFolder.cwd } : {}),
          status: 'running',
          lastActivityAt: deps.now(),
          link: `codex://threads/${threadId}`,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(request.permissionMode
            ? {
                permissionMode: request.permissionMode,
                watchHint: `Codex approval ${access.approvalPolicy}${reviewer ? ` (reviewer ${reviewer})` : ''}, sandbox ${appliedSandbox}.`,
              }
            : {}),
          ...(receipt ? { receipt } : {}),
          startedTurnId,
        },
      };
    } catch (error) {
      const made = threadId
        ? ` Thread ${threadId} was created, but its opening turn was not confirmed.`
        : '';
      return reject(
        'not_delivered',
        `${error instanceof Error ? error.message : String(error)}${made}`
      );
    } finally {
      releaseTitle?.();
      if (!exposedWorkFolder) {
        await workFolder?.release();
        if (request.preparation) await releaseWorkerSandbox(workFolder?.cwd, request.todoId);
      }
    }
  });
}

const runCodexStart = (superpipe({})('codex-start-work') as PipelineAPI)
  .input(['request', 'deps'])
  .pipe(selectCodexStartFolder, ['request', 'deps'], 'result:outcome')
  .pipe(startCodexThread, ['outcome', 'request', 'deps'], 'outcome')
  .endAsync('outcome') as (
  request: StartRequest,
  deps: CodexDesktopAdapterDeps
) => Promise<Result<WorkSummary>>;

export async function interruptCodexTurn(
  detail: CodexThreadDetail,
  deps: CodexDesktopAdapterDeps,
  expectedTurnId?: string
): Promise<Result<{ stopped: boolean }>> {
  const threadId = detail.thread.id;
  const turnId = await readActiveCodexTurn(detail.thread.rolloutPath);
  if (!turnId || (expectedTurnId && turnId !== expectedTurnId))
    return { ok: true, value: { stopped: false } };
  return withCodexAppServer<{ stopped: boolean }>(deps, async (server) => {
    try {
      await server.call('turn/interrupt', { threadId, turnId });
      return { ok: true, value: { stopped: true } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const activeTurnAfter = message.includes('thread not found')
        ? undefined
        : await readActiveCodexTurn(detail.thread.rolloutPath);
      return codexInterruptFailure({ threadId, turnId, message, activeTurnAfter });
    }
  });
}

const runCodexStop = (superpipe({})('codex-stop-work') as PipelineAPI)
  .input(['ref', 'deps'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:outcome')
  .pipe(interruptCodexTurn, ['outcome', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  deps: CodexDesktopAdapterDeps
) => Promise<Result<{ stopped: boolean }>>;

const runCodexTurns = (superpipe({})('codex-turns') as PipelineAPI)
  .input(['ref', 'cursor', 'limit', 'deps'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:outcome')
  .pipe(
    async (detail: CodexThreadDetail, cursor: string | undefined, limit: number | undefined) => ({
      ok: true as const,
      value: { turns: await readCodexTurnFacts(detail.thread.rolloutPath, cursor, limit) },
    }),
    ['outcome', 'cursor', 'limit'],
    'outcome'
  )
  .endAsync('outcome') as (
  ref: WorkRef,
  cursor: string | undefined,
  limit: number | undefined,
  deps: CodexDesktopAdapterDeps
) => Promise<Result<{ turns: WorkTurnFact[] }>>;

type CompactionAttempt = {
  human: boolean;
  unfinished?: boolean;
  expectedTurnId?: string;
  reconcile?: () => Promise<boolean>;
};

type CompactDeps = CodexDesktopAdapterDeps & { attempt: CompactionAttempt };

function completedDesktopCompaction(lines: readonly string[]) {
  let turn: { id?: string; persisted: boolean } | undefined;
  for (const line of lines) {
    const entry = parseLine(line);
    const { type, turn_id } = entry?.payload ?? {};
    if (entry?.type === 'compacted' && turn) turn.persisted = true;
    if (entry?.type !== 'event_msg') continue;
    const id = typeof turn_id === 'string' && turn_id ? turn_id : undefined;
    if (type === 'task_started') {
      if (turn) return { ...turn, ended: true };
      turn = { id, persisted: false };
      continue;
    }
    if (!turn || (turn.id && id && turn.id !== id)) continue;
    if (type === 'task_complete' || type === 'turn_aborted') return { ...turn, ended: true };
  }
  return { ...turn, ended: false };
}

const codexThreadBusy = () => reject('busy', 'The Codex thread still has a live turn.');

async function requireIdleCodexThread(detail: CodexThreadDetail): Promise<Gate<CodexThreadDetail>> {
  return (await readActiveCodexTurn(detail.thread.rolloutPath))
    ? { reason: codexThreadBusy() }
    : { value: detail };
}

function admitCodexCompactionFailure(error: unknown, threadId: string): Rejected {
  return codexAppHoldsThread(error, threadId)
    ? reject('busy', CODEX_APP_HOLDS_THREAD)
    : reject('not_delivered', error instanceof Error ? error.message : String(error));
}

async function compactIdleCodexThread(
  detail: CodexThreadDetail,
  deps: CompactDeps
): Promise<Result<{ compacted: boolean; turnId?: string }>> {
  const { attempt } = deps;
  const { id, rolloutPath: path } = detail.thread;
  const idle = async () => {
    if (attempt.human || deps.liveRequests?.facts(id).live?.active) return false;
    if (!attempt.expectedTurnId) return !(await readOpenCodexTurn(path));
    const marker = latestCodexTurnMarker(await readRolloutTail(path));
    return marker?.type === 'task_complete' && marker.turn_id === attempt.expectedTurnId;
  };
  try {
    if (!(await idle())) return codexThreadBusy();
    const { size } = await stat(path);
    const deadline = deps.now() + WORKER_COMPACTION_TIMEOUT_MS;
    const route = await requestCodexDesktopCompaction(deps.desktopSocketPath, id, idle);
    if (route === 'busy') return codexThreadBusy();
    const read = async () =>
      completedDesktopCompaction((await readTailLines(path, ROLLOUT_TAIL_BYTES, size)).lines);
    let stopped = false;
    let target: string | undefined;
    attempt.reconcile = async () => {
      const state = await read();
      target ??= state.id;
      if (!target || state.ended || (await readOpenCodexTurn(path)) !== target) return false;
      if (attempt.human && !stopped) {
        stopped = true;
        if (route === 'await_rollout')
          await requestCodexDesktopCompaction(
            deps.desktopSocketPath,
            id,
            async () => (await readOpenCodexTurn(path)) === target,
            true
          );
        else await interruptCodexTurn(detail, deps, target);
      }
      return true;
    };
    const finished = async (turnId?: string) => {
      target ??= turnId;
      if (attempt.human) await attempt.reconcile?.();
      return (await read()).ended || deps.now() >= deadline;
    };
    let failure = reject('not_delivered', 'Codex did not confirm compaction.');
    try {
      if (route === 'no_owner') {
        const result = await withCodexAppServer(deps, async (server) => {
          const turnId = await compactCodexThread(server, id, idle, finished);
          return turnId ? { ok: true, value: { compacted: true, turnId } } : failure;
        });
        if (result.ok) return result;
        failure = result;
      } else {
        while (!(await finished())) await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } catch (error) {
      failure = admitCodexCompactionFailure(error, id);
    }
    const { persisted, id: turnId, ended } = await read();
    target ??= turnId;
    attempt.unfinished = !!target && !ended;
    return persisted && (!target || target === turnId)
      ? { ok: true, value: { compacted: true, ...(turnId ? { turnId } : {}) } }
      : failure;
  } catch (error) {
    return admitCodexCompactionFailure(error, id);
  }
}

const runCodexCompact = (superpipe({})('codex-compact-work') as PipelineAPI)
  .input(['ref', 'deps'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:compaction')
  .pipe(requireOpenCodexThread, 'compaction', 'result:compaction')
  .pipe(requireIdleCodexThread, 'compaction', 'result:compaction')
  .pipe(
    async (detail: CodexThreadDetail, deps: CompactDeps) => ({
      value: await compactIdleCodexThread(detail, deps),
    }),
    ['compaction', 'deps'],
    'result:compaction'
  )
  .endAsync('compaction') as (
  ref: WorkRef,
  deps: CompactDeps
) => Promise<Result<{ compacted: boolean }>>;

async function requireCodexArchiveIdle(
  detail: CodexThreadDetail
): Promise<Gate<CodexThreadDetail>> {
  return !detail.thread.archived && (await readActiveCodexTurn(detail.thread.rolloutPath))
    ? { reason: codexThreadBusy() }
    : { value: detail };
}

async function admitCodexArchive(
  detail: CodexThreadDetail,
  admit: ArchiveAdmission
): Promise<Gate<CodexThreadDetail>> {
  const refused = await admit();
  return refused ? { reason: refused } : { value: detail };
}

function codexApprovalReviewParent(line: string): unknown {
  const entry = parseLine(line);
  return entry?.type === 'session_meta' && entry.payload?.thread_source === 'guardian_review'
    ? entry.payload.parent_thread_id
    : undefined;
}

async function readCodexApprovalReviewMarker(path: string, worker: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  );
  if (!file) return undefined;
  try {
    if (!(await file.stat()).isFile()) return undefined;
    const lines = file.readLines({ autoClose: false });
    try {
      for await (const line of lines) {
        if (codexApprovalReviewParent(line) !== worker) return undefined;
        const tail = await readOpenTailLines(file, ROLLOUT_TAIL_BYTES);
        return latestCodexTurnMarker(tail.lines)?.type;
      }
    } finally {
      lines.close();
    }
  } finally {
    await file.close();
  }
}

type AdmitRelatedArchive = NonNullable<Parameters<NonNullable<WorkAdapter['archive']>>[3]>;

async function requestCodexThreadArchive(
  server: CodexAppServer,
  threadId: string
): Promise<Rejected | null> {
  try {
    await server.call('thread/archive', { threadId });
    return null;
  } catch (error) {
    if (codexAppHoldsThread(error, threadId)) return reject('busy', CODEX_APP_HOLDS_THREAD);
    throw error;
  }
}

async function archiveCodexApprovalReviews(
  server: CodexAppServer,
  reviews: CodexApprovalReview[],
  worker: string,
  admit: AdmitRelatedArchive
): Promise<Rejected | null> {
  for (const { id, rolloutPath } of reviews) {
    const marker = await readCodexApprovalReviewMarker(rolloutPath, worker);
    if (
      (marker === 'task_complete' || marker === 'turn_aborted') &&
      (await admit({ adapter: 'codex-desktop', id }))
    ) {
      const refused = await requestCodexThreadArchive(server, id);
      if (refused) return refused;
    }
  }
  return null;
}

async function archiveCodexThread(
  detail: CodexThreadDetail,
  deps: CodexDesktopAdapterDeps,
  protection?: WorktreeProtection,
  admitRelated?: AdmitRelatedArchive,
  checkInput?: ArchiveInputCheck,
  onArchived?: () => Promise<void>
): Promise<Result<WorkArchived>> {
  const { id, folder, archived } = detail.thread;
  const readReviews = admitRelated ? deps.readApprovalReviews : undefined;
  if (archived) await onArchived?.();
  const reviews = archived ? await readReviews?.() : undefined;
  const archive = async (
    server?: CodexAppServer
  ): Promise<Result<WorktreeArchiveLock | undefined>> => {
    const primary = await withCodexArchiveWorktree<Result<WorktreeArchiveLock | undefined>>(
      folder,
      deps.worktreesDir,
      async (lock, retain) => {
        if (server && !archived) {
          const inputRefusal = await checkInput?.();
          if (inputRefusal) return inputRefusal;
          try {
            const refused = await requestCodexThreadArchive(server, id);
            if (refused) return refused;
          } catch (error) {
            if (!(error instanceof CodexRequestError)) retain();
            throw error;
          }
        }
        retain();
        return { ok: true, value: lock };
      }
    );
    if (!primary.ok) return primary;
    if (!archived) await onArchived?.();
    if (server && admitRelated && readReviews) {
      const refused = await archiveCodexApprovalReviews(
        server,
        reviews ?? (await readReviews()),
        id,
        admitRelated
      );
      if (refused) return refused;
    }
    return primary;
  };
  const appServer = () => deps.appServer().catch(() => deps.bootstrapServer());
  const nativeArchive =
    !archived || reviews?.length
      ? await withCodexAppServer({ appServer }, archive)
      : await archive();
  if (!nativeArchive.ok) return nativeArchive;
  const confirmRetainedArchive =
    archived && nativeArchive.value?.existing
      ? async () => {
          const current = await (deps.readThread ?? readCodexThread)(deps.statePath, id);
          return !!current?.thread.archived && current.thread.folder === folder;
        }
      : undefined;
  const worktree = await cleanupOwnedWorktree(folder, [deps.worktreesDir], {
    protection,
    archiveLock: nativeArchive.value,
    confirmRetainedArchive,
  });
  return { ok: true, value: { archived: !archived, ...(worktree ? { worktree } : {}) } };
}

const runCodexArchive = (superpipe({})('codex-archive-work') as PipelineAPI)
  .input(['ref', 'admit', 'deps', 'protection', 'admitRelated', 'checkInput', 'onArchived'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:archive')
  .pipe(requireCodexArchiveIdle, 'archive', 'result:archive')
  .pipe(admitCodexArchive, ['archive', 'admit'], 'result:archive')
  .pipe(
    async (
      detail: CodexThreadDetail,
      deps: CodexDesktopAdapterDeps,
      protection: WorktreeProtection | undefined,
      admitRelated: AdmitRelatedArchive | undefined,
      checkInput: ArchiveInputCheck | undefined,
      onArchived: (() => Promise<void>) | undefined
    ) => ({
      value: await archiveCodexThread(
        detail,
        deps,
        protection,
        admitRelated,
        checkInput,
        onArchived
      ),
    }),
    ['archive', 'deps', 'protection', 'admitRelated', 'checkInput', 'onArchived'],
    'result:archive'
  )
  .endAsync('archive') as (
  ref: WorkRef,
  admit: ArchiveAdmission,
  deps: CodexDesktopAdapterDeps,
  protection?: WorktreeProtection,
  admitRelated?: AdmitRelatedArchive,
  checkInput?: ArchiveInputCheck,
  onArchived?: () => Promise<void>
) => Promise<Result<WorkArchived>>;

async function restoreCodexThread(
  detail: CodexThreadDetail,
  deps: CodexDesktopAdapterDeps
): Promise<Result<WorkUnarchived>> {
  if (!detail.thread.archived) return { ok: true, value: { unarchived: false } };
  const appServer = () => deps.appServer().catch(() => deps.bootstrapServer());
  return withCodexAppServer({ appServer }, async (server) => {
    await server.call('thread/unarchive', { threadId: detail.thread.id });
    return { ok: true, value: { unarchived: true } };
  });
}

const runCodexUnarchive = (superpipe({})('codex-unarchive-work') as PipelineAPI)
  .input(['ref', 'deps'])
  .pipe(requireCodexThread, ['ref', 'deps'], 'result:unarchive')
  .pipe(restoreCodexThread, ['unarchive', 'deps'], 'unarchive')
  .endAsync('unarchive') as (
  ref: WorkRef,
  deps: CodexDesktopAdapterDeps
) => Promise<Result<WorkUnarchived>>;

export function createCodexDesktopAdapter(deps: CodexDesktopAdapterDeps): WorkAdapter {
  const compactions = new Map<
    string,
    { attempt: CompactionAttempt; pending: Promise<Result<{ compacted: boolean }>> }
  >();
  const releaseFinished = async (id: string) => {
    const current = compactions.get(id);
    if (!current?.attempt.unfinished || (await current.attempt.reconcile?.().catch(() => true)))
      return;
    if (compactions.get(id) === current) compactions.delete(id);
  };
  const admit = deps.admitWork ?? (<T>(send: () => Promise<T>) => send());
  const listing = createCodexListing();
  const list: CodexListThread = (thread) => {
    const facts = deps.liveRequests?.facts(thread.id) ?? NO_CODEX_FACTS;
    return listing.publish(
      thread.id,
      listedCodexStatus(codexStatus(thread, deps.now()), facts),
      thread.updatedAt,
      facts.waitBoundary?.wait
    );
  };
  const deliver = async (
    ref: WorkRef,
    message: string,
    from: string,
    mode: 'auto' | 'steer' | 'queue'
  ) => {
    const current = compactions.get(ref.id);
    if (current) {
      const { attempt, pending } = current;
      if (from === 'chat') attempt.human = true;
      const deadline = deps.now() + WORKER_COMPACTION_TIMEOUT_MS;
      try {
        await pending;
        while (await attempt.reconcile?.()) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          if (deps.now() >= deadline && (await attempt.reconcile?.())) return codexThreadBusy();
        }
        if (compactions.get(ref.id) === current) compactions.delete(ref.id);
      } catch {
        return reject('not_delivered', 'Codex compaction state is unknown.', true);
      }
    }
    const input = from === 'chat' ? message : `${message}\n${WORK_AGENT_INPUT}`;
    return admit(() =>
      mode === 'steer'
        ? runCodexSend(ref, input, deps, mode)
        : runCodexQueue(ref, input, deps, mode)
    );
  };
  return {
    id: 'codex-desktop',
    usageSource: { source: 'codex' },
    identity: { fixedProvider: 'openai', configurable: true },
    supportsStartPreparation: !!deps.prepareExecution,
    permissionModes: NEO_WORKER_PERMISSION_MODES,
    capabilities: [
      'find',
      'start',
      'rename',
      'send',
      'steer',
      'queue',
      'withdraw',
      'status',
      'turns',
      'stop',
      'compact',
      'archive',
      'unarchive',
    ],
    find: async (query) =>
      runCodexFind(
        query,
        deps,
        query.text && !query.location && deps.searchChats ? await deps.searchChats(query.text) : [],
        list
      ),
    sessions: async () =>
      (await loadCodexSnapshot({ includeClosed: true, limit: 0 }, deps, false, true)).threads.map(
        (thread) => ({
          id: thread.id,
          name: thread.title,
          ...list(thread),
          ...(thread.archived ? { archived: true } : {}),
        })
      ),
    startModels: async () => {
      const models = await withCodexAppServer(
        { appServer: deps.bootstrapServer },
        async (server) => {
          const catalog = await readCodexModels(server);
          return 'reason' in catalog ? catalog.reason : { ok: true, value: catalog.value };
        }
      );
      return models.ok ? models.value : undefined;
    },
    resolveStartConfiguration: (request) =>
      withCodexAppServer({ appServer: deps.bootstrapServer }, (server) =>
        selectCodexConfiguration({ model: request.model, effort: request.effort }, server)
      ),
    start: (request) => admit(() => runCodexStart(request, deps)),
    rename: (ref, title) => runCodexRename(ref, title, deps),
    send: (ref, message, context) => deliver(ref, message, context.from, 'auto'),
    steer: (ref, message, context) => deliver(ref, message, context.from, 'steer'),
    queue: (ref, message, context) => deliver(ref, message, context.from, 'queue'),
    withdraw: (ref, queuedSubmissionId) => runCodexWithdraw(ref, queuedSubmissionId, deps),
    status: async (ref, since, receipt) => {
      await releaseFinished(ref.id);
      return runCodexStatus(ref, deps, since, receipt, compactions.has(ref.id));
    },
    turns: (ref, cursor, limit) => runCodexTurns(ref, cursor, limit, deps),
    stop: (ref) => runCodexStop(ref, deps),
    compact: async (ref, _context, expectedTurnId) => {
      if (compactions.has(ref.id)) await releaseFinished(ref.id);
      if (compactions.has(ref.id))
        return reject('busy', 'Codex compaction is already in progress.');
      const attempt: CompactionAttempt = { human: false, expectedTurnId };
      const compaction = admit(() => runCodexCompact(ref, { ...deps, attempt }));
      compactions.set(ref.id, { attempt, pending: compaction });
      try {
        return await compaction;
      } finally {
        if (!attempt.unfinished) compactions.delete(ref.id);
      }
    },
    cacheUntil: async (ref) => {
      const found = await requireCodexThread(ref, deps);
      const at = 'reason' in found ? 0 : found.value.thread.updatedAt;
      return at ? at + CODEX_CACHE_MS : null;
    },
    archive: (ref, admit, protection, admitRelated, checkInput, _human, _checkout, onArchived) =>
      runCodexArchive(ref, admit, deps, protection, admitRelated, checkInput, onArchived),
    unarchive: (ref) => runCodexUnarchive(ref, deps),
  };
}
