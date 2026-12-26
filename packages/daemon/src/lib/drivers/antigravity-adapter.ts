import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type {
  AntigravitySteps,
  AntigravityStepsRead,
} from '../../storage/antigravity-cli-steps-read.ts';
import { ProcessJsonRpcTransport } from '../process-json-rpc.ts';
import { buildSafeProcessEnv } from '../safe-process-env.ts';
import { finishedTurns, readTurnCursor } from './antigravity-desktop-history.ts';
import { createAntigravityHistory } from './antigravity-history.ts';
import { createAntigravityStart } from './antigravity-start.ts';
import type { FindQuery, PlaceGroup, WorkAdapter, WorkSessionFact } from './types.ts';
import { reject } from './work-operations.ts';

const ADAPTER = 'antigravity-cli';
const MAX_PAGES = 10;
const DISCOVERY_TIMEOUT_MS = 15_000;
const ListCapability = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({ sessionCapabilities: z.object({ list: z.object({}) }) }),
});
const SessionPage = z.object({
  sessions: z.array(
    z.object({
      sessionId: z.string().min(1),
      cwd: z.string().refine(isAbsolute),
      title: z.string().nullish(),
      updatedAt: z.string().nullish(),
    })
  ),
  nextCursor: z.string().nullish(),
});
type Session = z.infer<typeof SessionPage>['sessions'][number] & { folder?: string };
type ReadOwnedFolders = (adapter: string) => Promise<readonly [id: string, folder: string][]>;
type ReadSteps = (read: AntigravityStepsRead) => Promise<AntigravitySteps | null>;
const ConversationId = z.uuid();

async function listSessions(
  query: FindQuery,
  transport: ProcessJsonRpcTransport,
  launchFolder: string,
  ownedFolders: ReadonlyMap<string, string>,
  desktopIds: ReadonlySet<string>
): Promise<Session[]> {
  const request = async (method: string, params: Record<string, unknown>) => {
    const response = await transport.sendRequest(method, params);
    if ('result' in response) return response.result;
    if (response.error.code === -32000)
      throw new Error('Sign in to Antigravity CLI before listing its sessions.');
    throw new Error(`Antigravity rejected ${method} (${response.error.code}).`);
  };
  const initialized = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  if (!ListCapability.safeParse(initialized).success)
    throw new Error('This Antigravity CLI version does not advertise ACP session discovery.');
  const sessions = new Map<string, Session>();
  const seenCursors = new Set<string>();
  const folder = query.folder ? normalize(query.folder) : undefined;
  const text = query.text?.toLowerCase();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = SessionPage.safeParse(await request('session/list', { cwd: folder, cursor }));
    if (!result.success) throw new Error('Antigravity returned an invalid ACP session list.');
    for (const session of result.data.sessions) {
      if (desktopIds.has(session.sessionId)) continue;
      const reported = normalize(session.cwd);
      const workspace =
        ownedFolders.get(session.sessionId) ?? (reported === launchFolder ? undefined : reported);
      if (folder && workspace !== folder) continue;
      if (query.idPrefix && !session.sessionId.startsWith(query.idPrefix)) continue;
      if (
        text &&
        ![session.title ?? '', workspace ?? ''].some((term) => term.toLowerCase().includes(text))
      )
        continue;
      if (!sessions.has(session.sessionId))
        sessions.set(session.sessionId, { ...session, folder: workspace });
    }
    cursor = result.data.nextCursor ?? undefined;
    if (!cursor || sessions.size >= query.limit) break;
    if (seenCursors.has(cursor))
      throw new Error('Antigravity repeated an ACP session list cursor.');
    seenCursors.add(cursor);
  }
  return [...sessions.values()];
}

async function readSessions(
  query: FindQuery,
  executable: string,
  ownedFolders: ReadonlyMap<string, string>,
  desktopIds: ReadonlySet<string>
): Promise<Session[]> {
  const launchFolder = normalize(homedir());
  const transport = new ProcessJsonRpcTransport({
    command: executable,
    cwd: launchFolder,
    args: ['acp', '--disable-telemetry'],
    replaceEnv: true,
    env: buildSafeProcessEnv(),
    onStderr: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Antigravity session discovery timed out.')),
      DISCOVERY_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([
      listSessions(query, transport, launchFolder, ownedFolders, desktopIds),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
    await transport.close();
  }
}

function groupSessions(
  sessions: readonly Session[],
  query: FindQuery,
  machine: string
): PlaceGroup[] {
  const groups = new Map<string | undefined, PlaceGroup>();
  for (const session of sessions) {
    const folder = session.folder;
    const lastActivityAt = Date.parse(session.updatedAt ?? '') || 0;
    let group = groups.get(folder);
    if (!group) {
      group = {
        place: {
          machine,
          ...(folder ? { folder, name: basename(folder) || folder } : { name: 'Antigravity CLI' }),
        },
        lastActivityAt,
        openCount: 0,
        archivedCount: 0,
        adapters: [ADAPTER],
        work: [],
      };
      groups.set(folder, group);
    }
    group.openCount += 1;
    group.lastActivityAt = Math.max(group.lastActivityAt, lastActivityAt);
    group.work.push({
      ref: { adapter: ADAPTER, id: session.sessionId },
      place: group.place,
      title: session.title?.trim() || group.place.name,
      status: 'done',
      lastActivityAt,
      watchHint: 'Open this session in Antigravity CLI. Discovery does not report live turn state.',
    });
  }
  return [...groups.values()].map((group) => ({
    ...group,
    work: group.work.sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, query.limit),
  }));
}

const find = (superpipe({})('antigravity-find') as PipelineAPI)
  .input(['query', 'executable', 'machine', 'ownedFolders', 'desktopIds'])
  .pipe(readSessions, ['query', 'executable', 'ownedFolders', 'desktopIds'], 'sessions')
  .pipe(groupSessions, ['sessions', 'query', 'machine'], 'groups')
  .endAsync('groups') as (
  query: FindQuery,
  executable: string,
  machine: string,
  ownedFolders: ReadonlyMap<string, string>,
  desktopIds: ReadonlySet<string>
) => Promise<PlaceGroup[]>;

export function createAntigravityAdapter(
  executable: string,
  machine: string,
  readOwnedFolders: ReadOwnedFolders = async () => [],
  readDesktopIds: () => Promise<readonly string[]> = async () => [],
  readSteps?: ReadSteps,
  writeSession?: (session: WorkSessionFact) => void
): WorkAdapter & { close: () => Promise<void> } {
  const readOwnedFolder = async (id: string) =>
    (await readOwnedFolders(ADAPTER)).find(([sessionId]) => sessionId === id)?.[1];
  const savedConversation = (id: string) => {
    const path = ConversationId.safeParse(id).success
      ? join(homedir(), '.gemini', 'antigravity-cli', 'conversations', `${id}.db`)
      : undefined;
    return path && existsSync(path) ? path : undefined;
  };
  const readListedFolder = async (id: string) => {
    if (!savedConversation(id)) return undefined;
    const query = { idPrefix: id, includeClosed: false, limit: 1 };
    const desktopIds = new Set(await readDesktopIds());
    const listed = await readSessions(query, executable, new Map(), desktopIds).catch(() => []);
    return listed.find((session) => session.sessionId === id)?.cwd;
  };
  const readTurns = createAntigravityHistory(
    executable,
    async (id) => (await readOwnedFolder(id)) ?? readListedFolder(id)
  );
  const control = createAntigravityStart(
    executable,
    machine,
    ADAPTER,
    readOwnedFolder,
    readTurns,
    writeSession
  );
  const turns: WorkAdapter['turns'] =
    readSteps &&
    (async (ref, cursor, limit = 10) => {
      const position = readTurnCursor(cursor);
      if (!position) return reject('not_found', 'Invalid Antigravity CLI turn cursor.');
      const path = savedConversation(ref.id);
      const saved = path ? await readSteps({ path, stepOffset: position.seq + 1 }) : null;
      if (!saved)
        return reject('not_found', 'Antigravity CLI has no saved steps for that conversation.');
      return {
        ok: true,
        value: { turns: finishedTurns(saved.steps, position.seq, saved.idle, limit) },
      };
    });
  return {
    ...control,
    readTurns,
    ...(turns ? { turns } : {}),
    id: ADAPTER,
    identity: { fixedProvider: 'antigravity', configurable: true },
    capabilities: [
      'find',
      'start',
      'status',
      'send',
      'steer',
      'stop',
      'compact',
      ...(turns ? (['turns'] as const) : []),
    ],
    steerBehavior: 'best_effort',
    unsupportedCapabilities: {
      rename:
        'Antigravity CLI does not expose rename over ACP. Open /resume in the CLI and press F2 on the conversation.',
      archive: 'Antigravity CLI has no ACP operation to archive a conversation.',
    },
    async find(query) {
      if (query.location) return [];
      const [folders, desktopIds] = await Promise.all([
        readOwnedFolders(ADAPTER),
        readDesktopIds(),
      ]);
      const ownedFolders = new Map(folders.map(([id, folder]) => [id, normalize(folder)]));
      return find(query, executable, machine, ownedFolders, new Set(desktopIds));
    },
  };
}
