import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { CopilotClient, SessionMetadata } from '@github/copilot-sdk';
import { buildSafeProcessEnv } from '../safe-process-env.ts';
import { copilotCliVersion, copilotRuntimeClient } from './copilot-runtime-client.ts';
import { isTempCwd } from './claude-feed.ts';
import { skipLocatedQuery } from './hyperneo-adapter.ts';
import { COPILOT_ADAPTER_ID } from './types.ts';
import type { FindQuery, PlaceGroup, WorkAdapter, WorkStatus, WorkSummary } from './types.ts';

const SESSIONS_PER_PLACE = 20;
const RECENT_MS = 2 * 60_000;
const LIST_REUSE_MS = 60_000;
const LIST_PAGE_SIZE = 50;
const LIST_PAGES = 10;
const LIST_HORIZON_MS = 90 * 24 * 60 * 60_000;
const LIST_OVERALL_TIMEOUT_MS = 15_000;
const TITLE_LIMIT = 80;
const HEAD_BYTES = 8192;

export interface CopilotSession {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: number;
}

export const COPILOT_CLIENT = {
  id: COPILOT_ADAPTER_ID,
  bin: 'copilot',
  app: {
    path: '/Applications/GitHub Copilot.app',
    bundleId: 'com.github.githubapp',
    link: (session: CopilotSession) => `ghapp://sessions/${encodeURIComponent(session.sessionId)}`,
  },
} as const;

export interface CopilotDiscoveryDeps {
  machine: string;
  now: () => number;
  listSessions: () => Promise<readonly CopilotSession[]>;
  ownSessions: () => Promise<ReadonlySet<string>>;
  projectFolder: (folder: string) => string | Promise<string>;
  link?: (session: CopilotSession) => string;
}

export async function copilotSessionFolder(
  sessionId: string,
  stateDir = join(homedir(), '.copilot', 'session-state')
): Promise<string | null> {
  if (!/^[\w-]+$/.test(sessionId)) return null;
  try {
    const handle = await open(join(stateDir, sessionId, 'events.jsonl'));
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
      const start = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0]);
      const cwd = start?.data?.context?.cwd;
      return typeof cwd === 'string' && cwd ? cwd : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export function copilotSessionTitle(title: string | null | undefined): string {
  const flat = (title ?? '')
    .replace(/^\[User\]:\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.slice(0, TITLE_LIMIT) || 'Untitled session';
}

export function planCopilotSessionWindow(
  metadata: readonly SessionMetadata[],
  since: number
): SessionMetadata[] {
  const ordered = [...metadata].sort((a, b) => b.modifiedTime.getTime() - a.modifiedTime.getTime());
  const limit = Math.min(ordered.length, LIST_PAGES * LIST_PAGE_SIZE);
  for (let end = LIST_PAGE_SIZE; end < limit; end += LIST_PAGE_SIZE) {
    const oldest = ordered[end - 1].modifiedTime.getTime();
    if (oldest && oldest < since) return ordered.slice(0, end);
  }
  return ordered.slice(0, limit);
}

async function resolveCopilotSessionFolders(
  metadata: readonly SessionMetadata[],
  cwd: string
): Promise<CopilotSession[]> {
  const sessions: CopilotSession[] = [];
  for (const session of metadata) {
    const folder = session.context?.workingDirectory ?? cwd;
    sessions.push({
      sessionId: session.sessionId,
      cwd:
        (folder === cwd
          ? await copilotSessionFolder(session.sessionId, join(cwd, '.copilot', 'session-state'))
          : null) ?? folder,
      title: copilotSessionTitle(session.summary),
      updatedAt: session.modifiedTime.getTime() || 0,
    });
  }
  return sessions;
}

const readCopilotSessions = (superpipe({})('copilot-discovery-list') as PipelineAPI)
  .input(['client', 'cwd', 'since'])
  .pipe(
    async (client: Pick<CopilotClient, 'start' | 'listSessions'>) => {
      await client.start();
      return client.listSessions();
    },
    'client',
    'metadata'
  )
  .pipe(planCopilotSessionWindow, ['metadata', 'since'], 'metadata')
  .pipe(resolveCopilotSessionFolders, ['metadata', 'cwd'], 'sessions')
  .endAsync('sessions') as (
  client: Pick<CopilotClient, 'start' | 'listSessions'>,
  cwd: string,
  since: number
) => Promise<CopilotSession[]>;

export { listCopilotSessions } from './copilot-thread.ts';

export async function listInCopilotThread(
  command: string,
  cwd = homedir(),
  overallTimeoutMs = LIST_OVERALL_TIMEOUT_MS,
  now = Date.now()
): Promise<CopilotSession[]> {
  const started = performance.now();
  const env = buildSafeProcessEnv();
  const version = await copilotCliVersion(command, env, overallTimeoutMs);
  const client = copilotRuntimeClient(version, command, env, join(cwd, '.copilot'), cwd);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    const remaining = overallTimeoutMs - (performance.now() - started);
    timer = setTimeout(
      () => reject(new Error(`Listing sessions timed out after ${overallTimeoutMs}ms`)),
      remaining
    );
  });
  try {
    return await Promise.race([readCopilotSessions(client, cwd, now - LIST_HORIZON_MS), timedOut]);
  } finally {
    clearTimeout(timer);
    await client.forceStop();
  }
}

export function reuseCopilotSessionList(
  list: () => Promise<readonly CopilotSession[]>,
  now: () => number
): () => Promise<readonly CopilotSession[]> {
  let last: { at: number; sessions: Promise<readonly CopilotSession[]> } | null = null;
  let listed: readonly CopilotSession[] | null = null;
  return () => {
    if (last && now() - last.at < LIST_REUSE_MS)
      return listed ? Promise.resolve(listed) : last.sessions;
    const sessions = list();
    last = { at: now(), sessions };
    sessions.then(
      (fresh) => {
        listed = fresh;
      },
      () => {}
    );
    return listed ? Promise.resolve(listed) : sessions;
  };
}

function copilotStatus(session: CopilotSession, now: number): WorkStatus {
  return now - session.updatedAt < RECENT_MS ? 'running' : 'done';
}

export async function loadCopilotSessions(deps: CopilotDiscoveryDeps) {
  const [own, sessions] = await Promise.all([deps.ownSessions(), deps.listSessions()]);
  return sessions.filter((session) => !own.has(session.sessionId) && !isTempCwd(session.cwd));
}

async function resolveCopilotFolders(
  sessions: readonly CopilotSession[],
  deps: CopilotDiscoveryDeps
) {
  return new Map(
    await Promise.all(
      [...new Set(sessions.map((session) => session.cwd))].map(
        async (folder) => [folder, await deps.projectFolder(folder)] as const
      )
    )
  );
}

export function buildCopilotGroups(
  sessions: readonly CopilotSession[],
  query: FindQuery,
  deps: CopilotDiscoveryDeps,
  folders: ReadonlyMap<string, string>
): PlaceGroup[] {
  const text = query.text?.toLowerCase();
  const now = deps.now();
  const byFolder = new Map<string, CopilotSession[]>();
  for (const session of sessions) {
    const folder = folders.get(session.cwd)!;
    if (query.folder && folder !== query.folder) continue;
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), session]);
  }
  return [...byFolder].flatMap(([folder, inFolder]) => {
    const name = basename(folder) || folder;
    const placeMatches = !text || `${name} ${folder}`.toLowerCase().includes(text);
    const place = { machine: deps.machine, folder, name };
    const work: WorkSummary[] = inFolder
      .filter((session) => placeMatches || session.title.toLowerCase().includes(text ?? ''))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, query.all ? undefined : SESSIONS_PER_PLACE)
      .map((session) => ({
        ref: { adapter: COPILOT_CLIENT.id, id: session.sessionId },
        copilotClient: 'cli',
        title: session.title,
        place,
        status: copilotStatus(session, now),
        lastActivityAt: session.updatedAt,
        ...(deps.link ? { link: deps.link(session) } : {}),
      }));
    if (!placeMatches && work.length === 0) return [];
    return [
      {
        place,
        lastActivityAt: Math.max(0, ...inFolder.map((session) => session.updatedAt)),
        openCount: inFolder.length,
        archivedCount: 0,
        adapters: [COPILOT_CLIENT.id],
        work,
      },
    ];
  });
}

const runCopilotFind = (superpipe({})('copilot-discovery-find') as PipelineAPI)
  .input(['query', 'deps'])
  .pipe(skipLocatedQuery, 'query', 'result:groups')
  .pipe(loadCopilotSessions, 'deps', 'sessions')
  .pipe(resolveCopilotFolders, ['sessions', 'deps'], 'folders')
  .pipe(buildCopilotGroups, ['sessions', 'query', 'deps', 'folders'], 'groups')
  .endAsync('groups') as (query: FindQuery, deps: CopilotDiscoveryDeps) => Promise<PlaceGroup[]>;

export interface CopilotDiscovery extends WorkAdapter {
  find(query: FindQuery, workers?: ReadonlySet<string>): ReturnType<WorkAdapter['find']>;
}

export function createCopilotDiscovery(deps: CopilotDiscoveryDeps): CopilotDiscovery {
  return {
    id: COPILOT_CLIENT.id,
    capabilities: ['find'],
    find: (query, workers = new Set<string>()) =>
      runCopilotFind(query, {
        ...deps,
        ownSessions: async () => new Set([...(await deps.ownSessions()), ...workers]),
      }),
  };
}
