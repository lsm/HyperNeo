import { readClaudeSenderMode } from './claude-receiver-mode.ts';
import { requireClaudeCliOwner } from './claude-session-owner.ts';
import { reject } from './work-operations.ts';
import { runLagPhase } from '../event-loop-activity.ts';
import { shareInFlight } from './share-in-flight.ts';
import { claudeCliWorkStatus, readClaudeCliStatus } from './claude-cli-status.ts';
import type {
  ClaudeDesktopAdapterDeps,
  ClaudeDesktopRecord,
  ClaudeLiveSession,
} from './claude-desktop-adapter.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { realpath } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import type { SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import type { WorkChatMatch } from '../../storage/work-chat-search.ts';
import { locateClaudeTranscript, readClaudeTranscriptMode } from './claude-desktop-adapter.ts';
import { claudeProjectsRoot, claudeTranscriptCwd, isTempCwd } from './claude-feed.ts';
import { readClaudeTurnFacts } from './claude-turn-facts.ts';
import { claudeBackgroundVerbs } from './claude-code-background.ts';
import type { DriverLimitRecorder } from './driver-limit.ts';
import type { SpawnFn } from '../runtime-spawn/types.ts';
import { listFeedFilesAsync, readFeedPrefix } from './work-feed.ts';
import { skipLocatedQuery } from './hyperneo-adapter.ts';
import { mergePlaceGroups, withChatEvidence } from './places.ts';
import type {
  FindQuery,
  PlaceGroup,
  WorkAdapter,
  WorkSummary,
  WorkRef,
  WorkCallContext,
  WorkDelivery,
  Result,
  Rejected,
  WorkSessionFact,
  WorkUnarchived,
} from './types.ts';

const SESSIONS_PER_PLACE = 10;
const TITLE_CHARS = 80;
const CWD_PREFIX_BYTES = 16 * 1024;
const HEAD_READS_AT_ONCE = 32;

export interface ClaudeCodeAdapterDeps {
  projectsDir?: string;
  usageLimited?: DriverLimitRecorder;
  runningLink?: ClaudeDesktopAdapterDeps['runningLink'];
  sendInbox?: (
    sessionId: string,
    text: string,
    context: WorkCallContext,
    fromMode: 'bypass' | 'prompting'
  ) => Promise<Result<WorkDelivery>>;
  desktopRecords?: () => Promise<readonly ClaudeDesktopRecord[]>;
  desktopSend?: WorkAdapter['send'];
  desktopStatus?: WorkAdapter['status'];
  liveSessions?: () => Promise<readonly ClaudeLiveSession[]>;
  liveSessionsListed?: () => Promise<readonly ClaudeLiveSession[]>;
  machine: string;
  spawn?: SpawnFn;
  searchChats: (text: string) => Promise<readonly WorkChatMatch[]>;
  desktopSessions: () => Promise<ReadonlySet<string>>;
  ownedSessions?: () => Promise<ReadonlySet<string>>;
  startedByUs?: (ref: WorkRef) => Promise<boolean>;
  sessionInfo?: (sessionId: string, dir: string) => Promise<SDKSessionInfo | undefined>;
  unarchiveSession?: (sessionId: string, dir: string) => Promise<void>;
}

type ClaudeInfo = SDKSessionInfo | undefined | { unreadable: string };

interface ClaudeFolder {
  sessionId: string;
  folder: string;
  at: number;
  temp?: boolean;
}

type FolderCache = Map<string, { at: number; record: ClaudeFolder | null }>;

async function readClaudeFolder(
  path: string,
  at: number,
  sessionId?: string
): Promise<ClaudeFolder | null | undefined> {
  try {
    const folder =
      claudeTranscriptCwd(await readFeedPrefix(path, CWD_PREFIX_BYTES), sessionId) ||
      claudeTranscriptCwd(await readFeedPrefix(path), sessionId);
    return folder
      ? { sessionId: basename(path, '.jsonl'), folder, at, temp: isTempCwd(folder) }
      : null;
  } catch {
    return undefined;
  }
}

export async function readClaudeCodeFolders(
  root: string,
  cache: FolderCache
): Promise<ClaudeFolder[]> {
  const files = await listFeedFilesAsync(root, Date.now() - 90 * 24 * 60 * 60_000, 2);
  const paths = new Set(files.map((file) => file.path));
  for (const path of cache.keys()) if (!paths.has(path)) cache.delete(path);
  const stale = files.filter((file) => cache.get(file.path)?.at !== file.mtime);
  for (let start = 0; start < stale.length; start += HEAD_READS_AT_ONCE) {
    const batch = stale.slice(start, start + HEAD_READS_AT_ONCE);
    const records = await Promise.all(batch.map((file) => readClaudeFolder(file.path, file.mtime)));
    batch.forEach((file, index) => {
      const record = records[index];
      if (record !== undefined) cache.set(file.path, { at: file.mtime, record });
    });
  }
  return files.flatMap((file) => {
    const known = cache.get(file.path);
    return known?.at === file.mtime && known.record ? [known.record] : [];
  });
}

function sessionTitle(chat: WorkChatMatch): string {
  const text = (chat.snippets.find((snippet) => snippet.role === 'user') ?? chat.snippets[0])?.text;
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > TITLE_CHARS
    ? `${flat.slice(0, TITLE_CHARS - 1)}…`
    : flat || 'Claude Code session';
}

export function buildClaudeCodeGroups(
  chats: readonly WorkChatMatch[],
  desktop: ReadonlySet<string>,
  query: FindQuery,
  machine: string,
  folders: readonly ClaudeFolder[] = [],
  owned: ReadonlySet<string> = new Set()
): PlaceGroup[] {
  const bySession = new Map(
    chats.length ? folders.map((record) => [record.sessionId, record]) : []
  );
  const elsewhere = (id: string) => desktop.has(id) || owned.has(id);
  const work: WorkSummary[] = chats
    .filter(
      (chat) =>
        chat.kind === 'claude' &&
        chat.sessionId &&
        !elsewhere(chat.sessionId) &&
        !bySession.get(chat.sessionId)?.temp
    )
    .filter((chat) => !query.folder || bySession.get(chat.sessionId ?? '')?.folder === query.folder)
    .slice(0, SESSIONS_PER_PLACE)
    .map((chat) =>
      withChatEvidence(
        {
          ref: { adapter: 'claude-code', id: chat.sessionId ?? '' },
          title: sessionTitle(chat),
          place: {
            machine,
            name: 'Claude Code',
            folder: bySession.get(chat.sessionId ?? '')?.folder,
          },
          status: 'done',
          lastActivityAt: chat.lastHitAt,
        },
        chat
      )
    );
  const groups: PlaceGroup[] = work.map((item) => ({
    place: item.place,
    lastActivityAt: item.lastActivityAt,
    openCount: 0,
    archivedCount: 1,
    adapters: ['claude-code'],
    work: [item],
  }));
  const text = query.text?.toLowerCase();
  const newest = new Map<string, ClaudeFolder>();
  for (const record of folders) {
    if (record.temp || (query.folder && record.folder !== query.folder)) continue;
    if ((newest.get(record.folder)?.at ?? -1) >= record.at || elsewhere(record.sessionId)) continue;
    newest.set(record.folder, record);
  }
  for (const record of newest.values()) {
    if (text && !record.folder.toLowerCase().includes(text)) continue;
    groups.push({
      place: { machine, folder: record.folder, name: basename(record.folder) },
      lastActivityAt: record.at,
      openCount: 0,
      archivedCount: 0,
      adapters: ['claude-code'],
      work: [],
    });
  }
  return mergePlaceGroups(groups, query.limit);
}

async function readClaudeInfo(
  deps: ClaudeCodeAdapterDeps,
  sessionId: string,
  dir: string
): Promise<ClaudeInfo> {
  try {
    return await deps.sessionInfo!(sessionId, dir);
  } catch (error) {
    return { unreadable: error instanceof Error ? error.message : String(error) };
  }
}

async function claudeCodeWorkspace(
  projectsDir: string,
  sessionId: string,
  recordedFolder?: string
) {
  const path = /^[\w-]+$/.test(sessionId)
    ? await locateClaudeTranscript(projectsDir, { cliSessionId: sessionId, cwd: recordedFolder })
    : null;
  return path
    ? ((await readClaudeFolder(path, 0, recordedFolder ? sessionId : undefined))?.folder ?? null)
    : null;
}

export async function verifiedClaudeCodeDirectory(
  sessionId: string,
  folder: string,
  canonicalDirectory: (path: string) => Promise<string> = realpath
) {
  if (!isAbsolute(folder)) return null;
  try {
    const recorded = await canonicalDirectory(folder);
    const cwd = await claudeCodeWorkspace(claudeProjectsRoot(), sessionId, folder);
    return cwd && isAbsolute(cwd) && (await canonicalDirectory(cwd)) === recorded ? recorded : null;
  } catch {
    return null;
  }
}

async function findClaudeCodeId(
  query: FindQuery,
  deps: ClaudeCodeAdapterDeps,
  excluded: ReadonlySet<string>
): Promise<PlaceGroup[]> {
  const id = query.id;
  if (!id || !deps.projectsDir || !deps.sessionInfo || excluded.has(id)) return [];
  const folder = await claudeCodeWorkspace(deps.projectsDir, id);
  if (!folder || isTempCwd(folder) || (query.folder && folder !== query.folder)) return [];
  const info = await readClaudeInfo(deps, id, folder);
  const found = info && !('unreadable' in info) ? info : undefined;
  const work: WorkSummary = {
    ref: { adapter: 'claude-code', id },
    title: found?.customTitle ?? found?.summary ?? 'Claude Code session',
    place: { machine: deps.machine, folder, name: basename(folder) },
    status: 'done',
    lastActivityAt: found?.lastModified ?? 0,
  };
  return [
    {
      place: work.place,
      lastActivityAt: work.lastActivityAt,
      openCount: 0,
      archivedCount: 0,
      adapters: ['claude-code'],
      work: [work],
    },
  ];
}

async function withClaudeArchiveState(
  groups: PlaceGroup[],
  deps: ClaudeCodeAdapterDeps
): Promise<PlaceGroup[]> {
  const { projectsDir, sessionInfo } = deps;
  if (!projectsDir || !sessionInfo) return groups;
  return Promise.all(
    groups.map(async (group) => ({
      ...group,
      work: await Promise.all(
        group.work.map(async (work): Promise<WorkSummary> => {
          const dir = work.place.folder ?? (await claudeCodeWorkspace(projectsDir, work.ref.id));
          const read = dir ? await readClaudeInfo(deps, work.ref.id, dir) : undefined;
          const info = read && !('unreadable' in read) ? read : undefined;
          if (info && info.archived !== true) return work;
          return { ...work, status: 'stopped', ...(info?.archived ? { archived: true } : {}) };
        })
      ),
    }))
  );
}

async function unarchiveClaudeCode(
  ref: WorkRef,
  deps: ClaudeCodeAdapterDeps,
  projectsDir: string
): Promise<Result<WorkUnarchived>> {
  const target = resolveClaudeRef(ref, (await deps.desktopRecords?.()) ?? []);
  if ('reason' in target)
    return {
      ...target.reason,
      detail: 'Claude Desktop registration is ambiguous; nothing changed.',
    };
  if (target.value.adapter === 'claude-desktop')
    return reject(
      'unsupported',
      `Claude Desktop owns this session; unarchive it with the ref ${JSON.stringify(target.value)}.`
    );
  const folder = await claudeCodeWorkspace(projectsDir, ref.id);
  if (!folder) return reject('not_found', `No transcript for Claude Code session ${ref.id}.`);
  const info = await readClaudeInfo(deps, ref.id, folder);
  if (info && 'unreadable' in info) return reject('unreachable', info.unreadable);
  if (!info) return reject('not_found', `No session record for Claude Code session ${ref.id}.`);
  if (info.archived !== true) return { ok: true, value: { unarchived: false } };
  await deps.unarchiveSession!(ref.id, folder);
  return { ok: true, value: { unarchived: true } };
}

const runClaudeCodeFind = (superpipe({})('claude-code-find-work') as PipelineAPI)
  .input(['query', 'deps', 'scan'])
  .pipe(skipLocatedQuery, 'query', 'result:groups')
  .pipe(
    async (query: FindQuery, deps: ClaudeCodeAdapterDeps) =>
      query.text ? await deps.searchChats(query.text) : [],
    ['query', 'deps'],
    'chats'
  )
  .pipe((deps: ClaudeCodeAdapterDeps) => deps.desktopSessions(), 'deps', 'desktop')
  .pipe((deps: ClaudeCodeAdapterDeps) => deps.ownedSessions?.() ?? new Set(), 'deps', 'owned')
  .pipe(
    (query: FindQuery, scan: () => Promise<ClaudeFolder[]>) => (query.id ? [] : scan()),
    ['query', 'scan'],
    'folders'
  )
  .pipe(
    (
      chats: WorkChatMatch[],
      desktop: ReadonlySet<string>,
      query: FindQuery,
      deps: ClaudeCodeAdapterDeps,
      folders: ClaudeFolder[],
      owned: ReadonlySet<string>
    ) => buildClaudeCodeGroups(chats, desktop, query, deps.machine, folders, owned),
    ['chats', 'desktop', 'query', 'deps', 'folders', 'owned'],
    'groups'
  )
  .pipe(
    async (
      groups: PlaceGroup[],
      query: FindQuery,
      deps: ClaudeCodeAdapterDeps,
      desktop: ReadonlySet<string>,
      owned: ReadonlySet<string>
    ) =>
      mergePlaceGroups(
        [...groups, ...(await findClaudeCodeId(query, deps, new Set([...desktop, ...owned])))],
        query.limit
      ),
    ['groups', 'query', 'deps', 'desktop', 'owned'],
    'groups'
  )
  .pipe(withClaudeArchiveState, ['groups', 'deps'], 'groups')
  .endAsync('groups') as (
  query: FindQuery,
  deps: ClaudeCodeAdapterDeps,
  scan: () => Promise<ClaudeFolder[]>
) => Promise<PlaceGroup[]>;

export function resolveClaudeRef(
  ref: WorkRef,
  records: readonly ClaudeDesktopRecord[]
): { value: WorkRef } | { reason: Rejected } {
  const matches = records.filter((record) => record.cliSessionId === ref.id);
  return matches.length > 1
    ? {
        reason: reject(
          'unreachable',
          'Claude Desktop registration is ambiguous; no message was sent.'
        ),
      }
    : {
        value: matches.length
          ? { ...ref, adapter: 'claude-desktop', id: matches[0].sessionId }
          : ref,
      };
}

const sendClaudeCliMessage = (superpipe({})('send-claude-cli-message') as PipelineAPI)
  .input(['ref', 'message', 'context', 'deps'])
  .pipe(
    async (deps: ClaudeCodeAdapterDeps) => (await deps.liveSessions?.().catch(() => [])) ?? [],
    'deps',
    'live'
  )
  .pipe(
    (ref: WorkRef, live: readonly ClaudeLiveSession[]) => requireClaudeCliOwner(ref.id, live),
    ['ref', 'live'],
    'result:outcome'
  )
  .pipe(
    (ref: WorkRef, live: readonly ClaudeLiveSession[], deps: ClaudeCodeAdapterDeps) =>
      readClaudeSenderMode(ref.id, live, async () =>
        deps.projectsDir
          ? readClaudeTranscriptMode(
              await locateClaudeTranscript(deps.projectsDir, { cliSessionId: ref.id }),
              ref.id
            )
          : null
      ),
    ['ref', 'live', 'deps'],
    'mode'
  )
  .pipe(
    (mode: 'bypass' | 'prompting' | Rejected) =>
      typeof mode === 'string' ? { value: mode } : { reason: mode },
    'mode',
    'result:outcome'
  )
  .pipe(
    (
      mode: 'bypass' | 'prompting',
      ref: WorkRef,
      message: string,
      context: WorkCallContext,
      deps: ClaudeCodeAdapterDeps
    ) => deps.sendInbox!(ref.id, message, context, mode),
    ['outcome', 'ref', 'message', 'context', 'deps'],
    'outcome'
  )
  .endAsync('outcome') as (
  ref: WorkRef,
  message: string,
  context: WorkCallContext,
  deps: ClaudeCodeAdapterDeps
) => Promise<Result<WorkDelivery>>;

function sendClaudeTarget(
  ref: WorkRef,
  message: string,
  context: WorkCallContext,
  deps: ClaudeCodeAdapterDeps
): Promise<Result<WorkDelivery>> | Rejected {
  return ref.adapter === 'claude-desktop'
    ? (deps.desktopSend?.(ref, message, context) ??
        reject('unsupported', 'The registered Claude Desktop send path is unavailable.'))
    : sendClaudeCliMessage(ref, message, context, deps);
}

const sendClaudeCodeMessage = (superpipe({})('send-claude-code-message') as PipelineAPI)
  .input(['ref', 'message', 'context', 'deps'])
  .pipe((deps: ClaudeCodeAdapterDeps) => deps.desktopRecords?.() ?? [], 'deps', 'records')
  .pipe(resolveClaudeRef, ['ref', 'records'], 'result:outcome')
  .pipe(sendClaudeTarget, ['outcome', 'message', 'context', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  message: string,
  context: WorkCallContext,
  deps: ClaudeCodeAdapterDeps
) => Promise<Result<WorkDelivery>>;

export function claudeCodeSessions(
  folders: readonly ClaudeFolder[],
  live: readonly ClaudeLiveSession[]
): WorkSessionFact[] {
  const running = new Map(live.map((session) => [session.sessionId, session]));
  return folders.map(({ sessionId, at }) => {
    const session = running.get(sessionId);
    return {
      id: sessionId,
      name: session?.name ?? '',
      status: (session && claudeCliWorkStatus(session.status)) ?? 'stopped',
      lastActivityAt: at,
    };
  });
}

export function createClaudeCodeAdapter(deps: ClaudeCodeAdapterDeps): WorkAdapter {
  const cache: FolderCache = new Map();
  const projectsDir = deps.projectsDir;
  const scan = projectsDir
    ? shareInFlight(() =>
        runLagPhase('scanner:claude_code', () => readClaudeCodeFolders(projectsDir, cache))
      )
    : async () => [];
  const liveSessions = deps.liveSessions ? shareInFlight(deps.liveSessions) : undefined;
  const liveSessionsListed = deps.liveSessionsListed
    ? shareInFlight(deps.liveSessionsListed)
    : liveSessions;
  const statusReader = liveSessions ?? liveSessionsListed;
  const status: WorkAdapter['status'] = statusReader
    ? async (ref, since, receipt) => {
        const target = resolveClaudeRef(ref, (await deps.desktopRecords?.()) ?? []);
        if ('reason' in target) return target.reason;
        if (target.value.adapter === 'claude-desktop')
          return (
            deps.desktopStatus?.(target.value, since, receipt) ??
            reject('unsupported', 'The registered Claude Desktop status path is unavailable.')
          );
        return readClaudeCliStatus(ref, since, receipt, {
          machine: deps.machine,
          projectsDir: projectsDir ?? '',
          liveSessions: statusReader,
          usageLimited: deps.usageLimited,
          runningLink: deps.runningLink,
          folder: async (id) =>
            (await scan()).find((record) => record.sessionId === id)?.folder ?? null,
        });
      }
    : undefined;
  const turns: WorkAdapter['turns'] = projectsDir
    ? async (ref, cursor, limit) => {
        const path = /^[\w-]+$/.test(ref.id)
          ? await locateClaudeTranscript(projectsDir, { cliSessionId: ref.id })
          : null;
        return path
          ? { ok: true, value: { turns: await readClaudeTurnFacts(path, cursor, limit) } }
          : reject('not_found', `No transcript for Claude Code session ${ref.id}.`);
      }
    : undefined;
  const sendInbox = deps.sendInbox;
  const sendDeps = { ...deps, liveSessions: deps.liveSessions ? liveSessions : liveSessionsListed };
  const send: WorkAdapter['send'] = sendInbox
    ? (ref, message, context) => sendClaudeCodeMessage(ref, message, context, sendDeps)
    : undefined;
  const unarchive: WorkAdapter['unarchive'] =
    projectsDir && deps.sessionInfo && deps.unarchiveSession
      ? (ref) => unarchiveClaudeCode(ref, deps, projectsDir)
      : undefined;
  const background = deps.spawn
    ? claudeBackgroundVerbs({
        spawn: deps.spawn,
        machine: deps.machine,
        startedByUs: deps.startedByUs,
      })
    : undefined;
  return {
    id: 'claude-code',
    usageSource: { source: 'claude' },
    capabilities: [
      'find',
      ...(background ? (['start', 'stop', 'archive'] as const) : []),
      ...(status ? (['status'] as const) : []),
      ...(turns ? (['turns'] as const) : []),
      ...(send ? (['send', 'steer'] as const) : []),
      ...(unarchive ? (['unarchive'] as const) : []),
    ],
    ...(background ? { identity: { fixedProvider: 'anthropic', configurable: false } } : {}),
    ...background,
    ...(send ? { send, steer: send } : {}),
    ...(unarchive ? { unarchive } : {}),
    ...(status ? { status } : {}),
    ...(turns ? { turns } : {}),
    find: (query) => runClaudeCodeFind(query, deps, scan),
    ...(liveSessionsListed
      ? {
          sessions: async () =>
            claudeCodeSessions(await scan(), await (liveSessions ?? liveSessionsListed)()),
        }
      : {}),
  };
}
