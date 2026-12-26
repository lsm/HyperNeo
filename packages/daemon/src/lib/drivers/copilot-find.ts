import { existsSync } from 'node:fs';
import { opendir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { errorMessage } from '../utils/error-message.ts';
import { skipLocatedQuery } from './hyperneo-adapter.ts';
import { mergePlaceGroups } from './places.ts';
import type { FindQuery, PlaceGroup, WorkAdapter, WorkSummary } from './types.ts';

type OwnedSummary = WorkSummary & { archived?: boolean };

const workerFile = /^[0-9a-f-]{36}\.json$/;

export async function copilotWorkerIds(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory))
      .filter((name) => workerFile.test(name))
      .map((name) => name.slice(0, -5));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function copilotOwnsSession(directory: string, id: string): boolean {
  return /^[0-9a-f-]{36}$/.test(id) && existsSync(join(directory, `${id}.json`));
}

export function createCopilotFind(
  discovery: WorkAdapter,
  directory: string,
  owns: (id: string) => boolean,
  summary: (id: string) => Promise<OwnedSummary | undefined>,
  desktop?: WorkAdapter
) {
  let listing: Promise<string[]> | undefined;
  const list = () =>
    (listing ??= (async () => {
      const ids: { id: string; at: number }[] = [];
      try {
        const dir = await opendir(directory, { bufferSize: 64 });
        try {
          for (let scanned = 0; scanned < 4096; scanned++) {
            const entry = await dir.read();
            if (!entry) break;
            if (entry.isFile() && workerFile.test(entry.name))
              ids.push({
                id: entry.name.slice(0, -5),
                at: (await stat(join(directory, entry.name))).mtimeMs,
              });
          }
        } finally {
          await dir.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return ids
        .sort((a, b) => b.at - a.at)
        .slice(0, 200)
        .map((item) => item.id);
    })().finally(() => {
      listing = undefined;
    }));
  const loadOwned = async () => {
    const owned: OwnedSummary[] = [];
    for (const id of await list()) {
      const work = await summary(id);
      if (work) owned.push(work);
    }
    return owned;
  };
  const load = async (query: FindQuery) => {
    const [external, owned, app] = await Promise.allSettled([
      Promise.resolve().then(() => discovery.find(query)),
      loadOwned(),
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
      owned: owned.value,
      failures,
    };
  };
  const combine = (loaded: Awaited<ReturnType<typeof load>>, query: FindQuery) => {
    const desktopIds = new Set(
      loaded.desktop.flatMap((group) => group.work.map((work) => work.ref.id))
    );
    const external = loaded.external.map((group) => {
      const work = group.work.filter((item) => !desktopIds.has(item.ref.id) && !owns(item.ref.id));
      return {
        ...group,
        work,
        openCount: Math.max(0, group.openCount - (group.work.length - work.length)),
      };
    });
    const desktopWork = loaded.desktop.flatMap((group) =>
      group.work.filter((item) => !owns(item.ref.id))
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
    if (!merged.some((group) => group.work.length)) throw loaded.failures[0].reason;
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
