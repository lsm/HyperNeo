import { access, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { errorMessage } from '../utils/error-message.ts';
import type { CopilotDiscovery } from './copilot-discovery.ts';
import { skipLocatedQuery } from './hyperneo-adapter.ts';
import { mergePlaceGroups } from './places.ts';
import type { FindQuery, PlaceGroup, WorkAdapter, WorkSummary } from './types.ts';

type OwnedSummary = WorkSummary & { archived?: boolean };

const workerFile = /^[0-9a-f-]{36}\.json$/;

async function recentWorkers(directory: string, names: string[]) {
  const ids: { id: string; at: number }[] = [];
  for (const name of names) {
    try {
      ids.push({ id: name.slice(0, -5), at: (await stat(join(directory, name))).mtimeMs });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return ids
    .sort((a, b) => b.at - a.at)
    .slice(0, 200)
    .map((item) => item.id);
}

async function listWorkers(directory: string) {
  const workers = new Set<string>();
  const candidates: string[] = [];
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const [index, entry] of entries.entries()) {
      if (!entry.isFile() || !workerFile.test(entry.name)) continue;
      workers.add(entry.name.slice(0, -5));
      if (index < 4096) candidates.push(entry.name);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { workers, recent: recentWorkers(directory, candidates) };
}

export function copilotOwnsSession(directory: string, id: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return Promise.resolve(false);
  return access(join(directory, `${id}.json`)).then(
    () => true,
    () => false
  );
}

export function createCopilotFind(
  discovery: CopilotDiscovery,
  directory: string,
  summary: (id: string) => Promise<OwnedSummary | undefined>,
  desktop?: WorkAdapter
) {
  let listing: ReturnType<typeof listWorkers> | undefined;
  const list = () =>
    (listing ??= listWorkers(directory).then(
      ({ workers, recent }) => ({
        workers,
        recent: recent.finally(() => {
          listing = undefined;
        }),
      }),
      (error) => {
        listing = undefined;
        throw error;
      }
    ));
  const loadOwned = async (recent: Promise<string[]>) => {
    const owned: OwnedSummary[] = [];
    for (const id of await recent) {
      const work = await summary(id);
      if (work) owned.push(work);
    }
    return owned;
  };
  const load = async (query: FindQuery) => {
    const { workers, recent } = await list();
    const [external, owned, app] = await Promise.allSettled([
      Promise.resolve().then(() => discovery.find(query, workers)),
      loadOwned(recent),
      Promise.resolve().then(
        () =>
          desktop?.find({ includeClosed: true, all: true, limit: 0, idPrefix: query.idPrefix }) ??
          []
      ),
    ]);
    if (owned.status === 'rejected') throw owned.reason;
    const failures: { source: string; reason: unknown }[] = [];
    if (external.status === 'rejected')
      failures.push({ source: 'External Copilot', reason: external.reason });
    if (app.status === 'rejected') failures.push({ source: 'Copilot Desktop', reason: app.reason });
    return {
      external: external.status === 'fulfilled' ? external.value : [],
      desktop: app.status === 'fulfilled' ? app.value : [],
      workers,
      owned: owned.value,
      failures,
    };
  };
  const combine = (loaded: Awaited<ReturnType<typeof load>>, query: FindQuery) => {
    const desktopIds = new Set(
      loaded.desktop.flatMap((group) => group.work.map((work) => work.ref.id))
    );
    const external = loaded.external.map((group) => {
      const work = group.work.filter(
        (item) => !desktopIds.has(item.ref.id) && !loaded.workers.has(item.ref.id)
      );
      return {
        ...group,
        work,
        openCount: Math.max(0, group.openCount - (group.work.length - work.length)),
      };
    });
    const desktopWork = loaded.desktop.flatMap((group) =>
      group.work.filter((item) => !loaded.workers.has(item.ref.id))
    );
    const groups = [...desktopWork, ...loaded.owned].map(({ archived, ...work }) => ({
      place: work.place,
      lastActivityAt: work.lastActivityAt,
      openCount: archived ? 0 : 1,
      archivedCount: archived ? 1 : 0,
      adapters: [discovery.id],
      work: [{ ...work, ...(archived ? { archived: true } : {}) }],
    }));
    const text = query.text?.toLowerCase();
    const merged = mergePlaceGroups([...external, ...groups], Number.MAX_SAFE_INTEGER).flatMap(
      (group) => {
        if (query.folder && group.place.folder !== query.folder) return [];
        const placeMatches =
          !text || `${group.place.name} ${group.place.folder ?? ''}`.toLowerCase().includes(text);
        const work = group.work
          .filter(
            (item) =>
              (query.includeClosed || (!item.archived && item.status !== 'stopped')) &&
              (placeMatches || item.title.toLowerCase().includes(text!))
          )
          .slice(0, query.all ? undefined : 20);
        return work.length || (placeMatches && !text) ? [{ ...group, work }] : [];
      }
    );
    if (!loaded.failures.length) return merged;
    if (query.strict || !merged.some((group) => group.work.length)) throw loaded.failures[0].reason;
    const hint = loaded.failures
      .map(({ source, reason }) => `${source} discovery unavailable: ${errorMessage(reason)}`)
      .join(' ');
    return merged.map((group) => ({
      ...group,
      work: group.work.map((item) => ({
        ...item,
        watchHint: item.watchHint ? `${item.watchHint} ${hint}` : hint,
      })),
    }));
  };
  return (superpipe({})('copilot-find') as PipelineAPI)
    .input(['query'])
    .pipe(skipLocatedQuery, 'query', 'result:groups')
    .pipe(load, 'query', 'loaded')
    .pipe(combine, ['loaded', 'query'], 'groups')
    .endAsync('groups') as (query: FindQuery) => Promise<PlaceGroup[]>;
}
