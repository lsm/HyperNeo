import { basename, join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  ANTIGRAVITY_DESKTOP_UNAVAILABLE,
  createAntigravityDesktopConnection,
} from './antigravity-desktop-channel.ts';
import {
  createAntigravityDesktopControl,
  readAntigravityDesktopArchived,
} from './antigravity-desktop-control.ts';
import { createAntigravityDesktopHistory } from './antigravity-desktop-history.ts';
import { skipLocatedQuery } from './hyperneo-adapter.ts';
import type { FindQuery, PlaceGroup, WorkAdapter, WorkSummary, WorkVerb } from './types.ts';

const ADAPTER = 'antigravity-desktop';
const CONTROL_VERBS = [
  'start',
  'rename',
  'send',
  'stop',
  'status',
  'turns',
  'archive',
] as const satisfies readonly WorkVerb[];

export type AntigravityDesktopRead = { statePath: string; query?: FindQuery };
export type AntigravityDesktopSession = {
  id: string;
  title: string;
  folder?: string;
  updatedAt: number;
};
type Read = (query: FindQuery) => Promise<AntigravityDesktopSession[]>;
type ReadArchived = () => Promise<ReadonlySet<string>>;

export function antigravityDesktopStatePath(home: string): string {
  return join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
}

function summarize(
  { id, title, folder, updatedAt }: AntigravityDesktopSession,
  machine: string,
  archived = false
): WorkSummary {
  return {
    ref: { adapter: ADAPTER, id },
    place: { machine, folder, name: folder ? basename(folder) || folder : 'Antigravity Desktop' },
    title,
    status: 'done',
    ...(archived ? { archived: true } : {}),
    lastActivityAt: updatedAt,
    watchHint:
      'Open this session in Antigravity Desktop. Discovery does not report live turn state.',
  };
}

function groupSessions(
  sessions: readonly AntigravityDesktopSession[],
  query: FindQuery,
  archived: ReadonlySet<string>,
  machine: string
) {
  const groups = new Map<string | undefined, PlaceGroup>();
  for (const session of sessions) {
    const work = summarize(session, machine, archived.has(session.id));
    if (work.archived && !query.includeClosed) continue;
    let group = groups.get(session.folder);
    if (!group) {
      group = {
        place: work.place,
        lastActivityAt: work.lastActivityAt,
        openCount: 0,
        archivedCount: 0,
        adapters: [ADAPTER],
        work: [],
      };
      groups.set(session.folder, group);
    }
    if (work.archived) group.archivedCount++;
    else group.openCount++;
    group.lastActivityAt = Math.max(group.lastActivityAt, work.lastActivityAt);
    group.work.push({ ...work, place: group.place });
  }
  return [...groups.values()];
}

async function withoutArchived(
  query: FindQuery,
  read: Read,
  sessions: AntigravityDesktopSession[],
  archived: ReadonlySet<string>
) {
  const dropped = query.includeClosed ? false : sessions.some(({ id }) => archived.has(id));
  if (!dropped || sessions.length < query.limit) return sessions;
  const wider = await read({ ...query, limit: query.limit + archived.size });
  return wider.filter(({ id }) => !archived.has(id)).slice(0, query.limit);
}

const find = (superpipe({})('antigravity-desktop-find') as PipelineAPI)
  .input(['query', 'read', 'readArchived', 'machine'])
  .pipe(skipLocatedQuery, 'query', 'result:groups')
  .pipe((query: FindQuery, read: Read) => read(query), ['query', 'read'], 'found')
  .pipe(
    async (sessions: AntigravityDesktopSession[], readArchived: ReadArchived) =>
      sessions.length ? readArchived() : new Set<string>(),
    ['found', 'readArchived'],
    'archived'
  )
  .pipe(withoutArchived, ['query', 'read', 'found', 'archived'], 'sessions')
  .pipe(groupSessions, ['sessions', 'query', 'archived', 'machine'], 'groups')
  .endAsync('groups') as (
  query: FindQuery,
  read: Read,
  readArchived: ReadArchived,
  machine: string
) => Promise<PlaceGroup[]>;

export function createAntigravityDesktopDiscovery(
  read: Read,
  machine: string,
  control?: { homeDir: string; available: () => boolean; launcher?: string }
): WorkAdapter {
  const readArchived: ReadArchived = control
    ? () => readAntigravityDesktopArchived(control.homeDir)
    : async () => new Set();
  const discovery = {
    id: ADAPTER,
    find: (query: FindQuery) => find(query, read, readArchived, machine),
  };
  if (!control) return { ...discovery, capabilities: ['find'] };
  const available = () => !!control.launcher || control.available();
  const connect = createAntigravityDesktopConnection(control.homeDir, control.launcher);
  const findSession = async (id: string) => (await read({ id, includeClosed: true, limit: 1 }))[0];
  const describe = (session: AntigravityDesktopSession) => summarize(session, machine);
  return {
    ...discovery,
    get capabilities(): WorkAdapter['capabilities'] {
      return available() ? ['find', ...CONTROL_VERBS] : ['find'];
    },
    get unsupportedCapabilities() {
      return available()
        ? {}
        : Object.fromEntries(CONTROL_VERBS.map((verb) => [verb, ANTIGRAVITY_DESKTOP_UNAVAILABLE]));
    },
    ...createAntigravityDesktopControl({
      homeDir: control.homeDir,
      machine,
      connect,
      find: findSession,
      summarize: describe,
    }),
    ...createAntigravityDesktopHistory(control.homeDir, findSession, describe, connect),
  };
}
