import { existsSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { CursorStore, CursorStoreRead } from '../../storage/cursor-cli-store-read.ts';
import { readTurnUrls } from '../../storage/hyperneo-turn-facts-read.ts';
import { ProcessJsonRpcTransport } from '../process-json-rpc.ts';
import { buildSafeProcessEnv } from '../safe-process-env.ts';
import { readTurnCursor } from './antigravity-desktop-history.ts';
import { createAcpReplayHistory } from './antigravity-history.ts';
import { createCursorStart } from './cursor-start.ts';
import { skipLocatedQuery } from './hyperneo-adapter.ts';
import type {
  ArchiveAdmission,
  FindQuery,
  PlaceGroup,
  Result,
  WorkAdapter,
  WorkSessionFact,
  WorkSummary,
} from './types.ts';
import { reject } from './work-operations.ts';

const ADAPTER = 'cursor-cli';
const MAX_PAGES = 10;
const DISCOVERY_TIMEOUT_MS = 30_000;
const InitializeResult = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({
    sessionCapabilities: z.object({ list: z.object({}) }),
  }),
});
const SessionList = z.object({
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
type Session = z.infer<typeof SessionList>['sessions'][number];
type ReadStore = (read: CursorStoreRead) => Promise<CursorStore | null>;
type ArchiveState = {
  read: () => ReadonlySet<string>;
  save: (session: WorkSessionFact & { archived: boolean }) => Promise<number>;
};
const SessionId = z.uuid();

const titleOf = (session: Session) => session.title?.trim() || 'Untitled Cursor session';

function matches(session: Session, query: FindQuery): boolean {
  return (
    (!query.id || session.sessionId === query.id) &&
    (!query.idPrefix || session.sessionId.startsWith(query.idPrefix)) &&
    (!query.folder || query.folder === session.cwd) &&
    (!query.text ||
      `${titleOf(session)} ${session.cwd}`.toLowerCase().includes(query.text.toLowerCase()))
  );
}

async function listSessions(
  command: string,
  home: string,
  query: FindQuery,
  archived: ReadonlySet<string>
) {
  const transport = new ProcessJsonRpcTransport({
    command,
    args: ['acp'],
    cwd: home,
    env: buildSafeProcessEnv(),
    replaceEnv: true,
    requestTimeoutMs: 15_000,
    onStderr: () => {},
  });
  async function request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const response = await transport.sendRequest(method, params);
    if ('result' in response) return response.result;
    if (response.error.code === -32000 || response.error.message === 'Authentication required')
      throw new Error('Cursor CLI authentication required. Run cursor-agent login.');
    throw new Error(`Cursor CLI rejected ${method} (${response.error.code}).`);
  }

  async function readPages(): Promise<Session[]> {
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (!InitializeResult.safeParse(init).success)
      throw new Error('Cursor CLI does not support ACP session listing.');
    const sessions = new Map<string, Session>();
    const seenCursors = new Set<string>();
    const remainingArchived = new Set(query.includeClosed ? [] : archived);
    let cursor: string | undefined;
    let chargedPages = 0;
    while (chargedPages < MAX_PAGES) {
      const result = SessionList.safeParse(
        await request('session/list', { cwd: query.folder, cursor })
      );
      if (!result.success) throw new Error('Cursor CLI returned invalid session metadata.');
      let skippedNewArchive = false;
      for (const session of result.data.sessions) {
        if (sessions.has(session.sessionId) || !matches(session, query)) continue;
        if (!query.includeClosed && archived.has(session.sessionId)) {
          if (remainingArchived.delete(session.sessionId)) skippedNewArchive = true;
          continue;
        }
        sessions.set(session.sessionId, session);
        if (query.id || sessions.size >= query.limit) return [...sessions.values()];
      }
      if (!skippedNewArchive) chargedPages++;
      const next = result.data.nextCursor;
      if (!next) return [...sessions.values()];
      if (seenCursors.has(next)) throw new Error('Cursor CLI repeated an ACP session cursor.');
      seenCursors.add(next);
      cursor = next;
    }
    throw new Error('Cursor CLI exceeded the ACP session page limit.');
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Cursor CLI session discovery timed out.')),
      DISCOVERY_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([readPages(), deadline]);
  } finally {
    clearTimeout(timer);
    await transport.close();
  }
}

function groupSessions(
  sessions: readonly Session[],
  machine: string,
  archived: ReadonlySet<string>
): PlaceGroup[] {
  const groups = new Map<string, PlaceGroup>();
  for (const session of sessions) {
    const folder = session.cwd;
    const name = basename(folder) || folder;
    const place = { machine, folder, name };
    const lastActivityAt = Date.parse(session.updatedAt ?? '') || 0;
    const closed = archived.has(session.sessionId);
    const work: WorkSummary = {
      ref: { adapter: ADAPTER, id: session.sessionId },
      place,
      title: titleOf(session),
      lastActivityAt,
      status: closed ? 'stopped' : 'done',
      ...(closed ? { archived: true } : {}),
      watchHint: 'Open this session in Cursor CLI. Discovery does not report live turn state.',
    };
    const group = groups.get(folder);
    if (group) {
      group.work.push(work);
      if (closed) group.archivedCount++;
      else group.openCount++;
      group.lastActivityAt = Math.max(group.lastActivityAt, lastActivityAt);
    } else {
      groups.set(folder, {
        place,
        work: [work],
        adapters: [ADAPTER],
        lastActivityAt,
        openCount: closed ? 0 : 1,
        archivedCount: closed ? 1 : 0,
      });
    }
  }
  return [...groups.values()];
}

const find = (superpipe({})('cursor-discovery-find') as PipelineAPI)
  .input(['query', 'command', 'home', 'machine', 'archived'])
  .pipe(skipLocatedQuery, 'query', 'result:groups')
  .pipe(listSessions, ['command', 'home', 'query', 'archived'], 'sessions')
  .pipe(groupSessions, ['sessions', 'machine', 'archived'], 'groups')
  .endAsync('groups') as (
  query: FindQuery,
  command: string,
  home: string,
  machine: string,
  archived: ReadonlySet<string>
) => Promise<PlaceGroup[]>;

const changeCursorArchive = (superpipe({})('cursor-cli-archive-state') as PipelineAPI)
  .input(['id', 'archived', 'command', 'home', 'state', 'admit'])
  .pipe((state: ArchiveState) => state.read(), 'state', 'current')
  .pipe((id: string): FindQuery => ({ id, limit: 1, includeClosed: true }), 'id', 'query')
  .pipe(listSessions, ['command', 'home', 'query', 'current'], 'sessions')
  .pipe(
    async ([session]: Session[], admit?: ArchiveAdmission) => {
      if (!session) return { reason: reject('not_found', 'Cursor CLI session not found.') };
      const refused = await admit?.();
      return refused ? { reason: refused } : { value: session };
    },
    ['sessions', 'admit'],
    'result:outcome'
  )
  .pipe(
    async (
      session: Session,
      archived: boolean,
      current: ReadonlySet<string>,
      state: ArchiveState
    ) => {
      const changed = current.has(session.sessionId) !== archived;
      if (changed)
        await state.save({
          id: session.sessionId,
          name: titleOf(session),
          status: 'done',
          archived,
          lastActivityAt: Date.parse(session.updatedAt ?? '') || 0,
        });
      return { ok: true, value: changed };
    },
    ['outcome', 'archived', 'current', 'state'],
    'outcome'
  )
  .endAsync('outcome') as (
  id: string,
  archived: boolean,
  command: string,
  home: string,
  state: ArchiveState,
  admit?: ArchiveAdmission
) => Promise<Result<boolean>>;

export function createCursorDiscovery(
  command: string,
  home: string,
  machine: string,
  readOwnedFolders: (
    adapter: string
  ) => Promise<readonly [id: string, folder: string][]> = async () => [],
  readStore?: ReadStore,
  writeSession?: (session: WorkSessionFact) => void,
  archiveState?: ArchiveState
): WorkAdapter & { close: () => Promise<void> } {
  const readOwnedFolder = async (id: string) =>
    (await readOwnedFolders(ADAPTER)).find(([sessionId]) => sessionId === id)?.[1];
  const turns: WorkAdapter['turns'] =
    readStore &&
    (async (ref, cursor, limit = 10) => {
      const position = readTurnCursor(cursor);
      if (!position) return reject('not_found', 'Invalid Cursor CLI turn cursor.');
      const path = SessionId.safeParse(ref.id).success
        ? join(home, '.cursor', 'acp-sessions', ref.id, 'store.db')
        : undefined;
      const saved = path && existsSync(path) ? await readStore({ path }) : null;
      if (!saved)
        return reject('not_found', 'Cursor CLI has no readable saved turns for that session.');
      const first = position.seq + 1;
      const finished = saved.idle ? saved.turns : saved.turns.slice(0, -1);
      const page = finished.slice(first, first + limit).map((turn, index) => ({
        id: turn.id,
        startedAt: turn.startedAt,
        endedAt: turn.endedAt,
        ended: 'done',
        inputs: [turn.id],
        urls: readTurnUrls(turn.replies),
        finalUrls: readTurnUrls(turn.replies.slice(-1)),
        complete: true,
        cursor: JSON.stringify({ seq: first + index, consumed: 0 }),
      }));
      return { ok: true, value: { turns: page } };
    });
  const readArchived = () => archiveState?.read() ?? new Set<string>();
  const { withIdleSession, ...control } = createCursorStart(
    command,
    machine,
    ADAPTER,
    readOwnedFolder,
    writeSession,
    (id) => readArchived().has(id)
  );
  const archive: WorkAdapter['archive'] =
    archiveState &&
    (async (ref, admit) => {
      const result = await withIdleSession(ref.id, () =>
        changeCursorArchive(ref.id, true, command, home, archiveState, admit)
      );
      return result.ok ? { ok: true, value: { archived: result.value } } : result;
    });
  const unarchive: WorkAdapter['unarchive'] =
    archiveState &&
    (async (ref) => {
      const result = await withIdleSession(ref.id, () =>
        changeCursorArchive(ref.id, false, command, home, archiveState)
      );
      return result.ok ? { ok: true, value: { unarchived: result.value } } : result;
    });
  return {
    ...control,
    archive,
    unarchive,
    readTurns: createAcpReplayHistory(command, ['acp'], 'cursor', readOwnedFolder),
    ...(turns ? { turns } : {}),
    id: ADAPTER,
    identity: { fixedProvider: 'cursor', configurable: true },
    capabilities: [
      'find',
      'start',
      'status',
      'send',
      'steer',
      'stop',
      ...(archiveState ? (['archive', 'unarchive'] as const) : []),
      ...(turns ? (['turns'] as const) : []),
    ],
    steerBehavior: 'best_effort',
    unsupportedCapabilities: {
      queue:
        'Cursor CLI never holds a prompt for later. A prompt sent during a turn cancels that turn and runs at once, so HyperNeo offers it as steer.',
    },
    find: (query) => find(query, command, home, machine, readArchived()),
  };
}
