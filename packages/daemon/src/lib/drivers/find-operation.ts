import { neoToolDescription } from '@hyperneo/prompts';
import { WorkerIdentitySchema } from './worker-identity-schema.ts';
import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { runLagPhase } from '../event-loop-activity.ts';
import { basename, isAbsolute, join, normalize } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { defineOperation } from '../operations/registry.ts';
import { readWorkspaceIdentity, identifyWorkspaces } from './code-identity.ts';
import { mergePlaceGroups, placeKey, stampDaemon } from './places.ts';
import type { OperationCaller } from '../operations/registry.ts';
import {
  PlaceGroupSchema,
  WorkRefSchema,
  type FindQuery,
  type PlaceGroup,
  type WorkAdapter,
} from './types.ts';

export const FindWorkInputSchema = z.object({
  idPrefix: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Find HyperNeo sessions or Codex threads by ID prefix, before history limits. Multiple matches remain explicit.'
    ),
  text: z.string().trim().min(1).max(200).optional(),
  id: z.string().trim().min(1).max(200).optional(),
  session: z.string().trim().min(1).max(200).optional(),
  folder: z.string().min(1).optional(),
  location: z
    .string()
    .min(1)
    .optional()
    .describe('The location of a place that has no folder, as work.find returned it.'),
  adapters: z.array(z.string().min(1)).optional(),
  includeClosed: z.boolean().default(false),
  limit: z.number().int().min(1).max(50).default(20),
  localOnly: z.boolean().default(false),
  daemon: z.string().min(1).optional(),
  since: z.number().int().nonnegative().optional(),
  cursor: z
    .string()
    .regex(/^\d+\.\d+$/)
    .optional()
    .describe('The cursor of the previous reply, to read the next page of the same query.'),
});

export const FindWorkResultSchema = z.object({
  places: z.array(PlaceGroupSchema),
  unreachable: z.array(z.object({ source: z.string(), reason: z.string() })),
  more: z.boolean().optional(),
  cursor: z.string().optional(),
  session: z
    .object({
      name: z.string(),
      match: z.enum(['exact', 'ambiguous', 'none']),
      near: z
        .array(
          z.object({
            ref: WorkRefSchema,
            title: z.string(),
            worker: WorkerIdentitySchema.optional(),
          })
        )
        .optional(),
    })
    .optional(),
});

export const FIND_RESULT_BUDGET_CHARS = 60_000;
export const FIND_AGENT_RESULT_BUDGET_CHARS = 16_000;
const TITLE_BUDGET_CHARS = 200;

type FindInput = z.infer<typeof FindWorkInputSchema>;
type FindResult = z.infer<typeof FindWorkResultSchema>;
type SourceOutcome = {
  groups: PlaceGroup[];
  unreachable: FindResult['unreachable'];
  more?: boolean;
};

export interface RemoteDaemons {
  list(): { daemonId: string }[];
  invoke(
    daemonId: string,
    name: string,
    input: unknown,
    options?: { timeoutMs?: number }
  ): Promise<unknown>;
}

export interface NamedFolderDeps {
  machine: string;
  homeDir: string;
  isDirectory(folder: string): Promise<boolean>;
}

export interface FindWorkDeps {
  adapters(): readonly WorkAdapter[];
  refreshAdapters?: () => Promise<void>;
  remote: RemoteDaemons;
  mirrorProjects?(groups: readonly PlaceGroup[]): void | Promise<void>;
  namedFolder?: NamedFolderDeps;
  ownPlaces?(caller: OperationCaller): ReadonlySet<string>;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function selectFindAdapters(
  input: FindInput,
  deps: FindWorkDeps
): Promise<WorkAdapter[]> {
  await deps.refreshAdapters?.();
  return deps
    .adapters()
    .filter(
      (adapter) =>
        adapter.capabilities.includes('find') &&
        (!input.idPrefix ||
          input.id ||
          input.adapters ||
          ['hyperneo', 'codex-desktop'].includes(adapter.id)) &&
        (!input.adapters || input.adapters.includes(adapter.id))
    );
}

export function toFindQuery(input: FindInput): FindQuery {
  return input.id
    ? {
        all: true,
        id: input.id,
        folder: input.folder,
        location: input.location,
        includeClosed: true,
        limit: 50,
      }
    : {
        ...(input.idPrefix ? { idPrefix: input.idPrefix } : {}),
        text: input.text,
        folder: input.folder,
        location: input.location,
        includeClosed: input.includeClosed,
        limit: input.session ? 50 : input.limit,
        ...(input.since === undefined ? {} : { all: true }),
      };
}

export function expandFindFolder(input: FindInput, deps: FindWorkDeps): FindInput {
  const folder = input.folder?.trim();
  const homeDir = deps.namedFolder?.homeDir;
  if (!folder || !homeDir) return input;
  const expanded =
    folder === '~' ? homeDir : folder.startsWith('~/') ? join(homeDir, folder.slice(2)) : folder;
  return isAbsolute(expanded)
    ? { ...input, folder: normalize(expanded).replace(/(.)\/+$/, '$1') }
    : input;
}

export async function readNamedFolder(
  input: FindInput,
  deps: FindWorkDeps
): Promise<{ folder?: string }> {
  const { folder } = input;
  if (input.id || !folder || !isAbsolute(folder) || !deps.namedFolder) return {};
  return (await deps.namedFolder.isDirectory(folder)) ? { folder } : {};
}

export function addNamedPlace(
  local: SourceOutcome,
  named: { folder?: string },
  deps: FindWorkDeps
): SourceOutcome {
  const { folder } = named;
  const machine = deps.namedFolder?.machine;
  const known = local.groups.some((group) =>
    [group.place, ...(group.workspaces ?? [])].some((place) => place.folder === folder)
  );
  if (!folder || !machine || known) return local;
  return {
    ...local,
    groups: [
      ...local.groups,
      {
        place: { machine, folder, name: basename(folder) },
        lastActivityAt: 0,
        openCount: 0,
        archivedCount: 0,
        adapters: [],
        work: [],
      },
    ],
  };
}

const sessionName = (title: string) => title.trim().replace(/\s+/g, ' ').toLowerCase();
const NEAR_SESSIONS = 5;

export function searchFindSession(input: FindInput): FindInput {
  return input.session ? { ...input, text: input.session } : input;
}

export function keepFindSession(
  groups: readonly PlaceGroup[],
  session: string | undefined
): PlaceGroup[] {
  if (!session) return [...groups];
  const name = sessionName(session);
  return groups.flatMap((group) => {
    const work = group.work.filter((item) => sessionName(item.title) === name);
    return work.length ? [{ ...group, work }] : [];
  });
}

export function findSessionVerdict(
  session: string,
  matched: readonly PlaceGroup[],
  searched: readonly PlaceGroup[]
): NonNullable<FindResult['session']> {
  const count = matched.reduce((total, group) => total + group.work.length, 0);
  if (count) return { name: session, match: count === 1 ? 'exact' : 'ambiguous' };
  const near = searched
    .flatMap((group) =>
      group.work.map(({ ref, title, worker }) => ({
        ref,
        title,
        worker: worker ?? workerIdentity(ref, title),
      }))
    )
    .slice(0, NEAR_SESSIONS);
  return { name: session, match: 'none', near };
}

export function keepFindId(groups: readonly PlaceGroup[], id: string | undefined): PlaceGroup[] {
  if (!id) return [...groups];
  return groups.flatMap((group) => {
    const work = group.work.filter((item) => item.ref.id === id);
    return work.length ? [{ ...group, work }] : [];
  });
}

export async function findLocally(
  adapters: readonly WorkAdapter[],
  query: FindQuery
): Promise<SourceOutcome> {
  const settled = await Promise.allSettled(
    adapters.map(async (adapter) =>
      runLagPhase(`work:find:${adapter.id}`, async () => {
        const groups = await adapter.find(query);
        if (adapter.id !== 'claude-code') return groups;
        return Promise.all(
          groups.map(async (group) => ({
            ...group,
            work: await Promise.all(
              group.work.map(async (work) => {
                const current = await adapter.status?.(work.ref);
                return {
                  ...work,
                  title: current?.ok ? current.value.title : work.title,
                  worker: workerIdentity(work.ref, current?.ok ? current.value.title : null),
                };
              })
            ),
          }))
        );
      })
    )
  );
  return settled.reduce<SourceOutcome>(
    (outcome, result, index) =>
      result.status === 'fulfilled'
        ? { ...outcome, groups: [...outcome.groups, ...result.value] }
        : {
            ...outcome,
            unreachable: [
              ...outcome.unreachable,
              { source: adapters[index].id, reason: describe(result.reason) },
            ],
          },
    { groups: [], unreachable: [] }
  );
}

async function findOnDaemon(
  daemonId: string,
  input: FindInput,
  deps: FindWorkDeps
): Promise<FindResult> {
  const { daemon: _daemon, ...query } = input;
  const reply = FindWorkResultSchema.safeParse(
    await deps.remote.invoke(daemonId, 'work.find', {
      ...query,
      localOnly: true,
    })
  );
  if (!reply.success) throw new Error('unusable work.find reply');
  return {
    ...reply.data,
    places: stampDaemon(reply.data.places, daemonId),
    unreachable: reply.data.unreachable.map(({ source, reason }) => ({
      source: `${daemonId}/${source}`,
      reason,
    })),
  };
}

export async function findRemotely(input: FindInput, deps: FindWorkDeps): Promise<SourceOutcome> {
  if (input.localOnly) return { groups: [], unreachable: [] };
  const daemons = deps.remote.list();
  const settled = await Promise.allSettled(
    daemons.map(({ daemonId }) => findOnDaemon(daemonId, { ...input, cursor: undefined }, deps))
  );
  return settled.reduce<SourceOutcome>(
    (outcome, result, index) =>
      result.status === 'fulfilled'
        ? {
            groups: [...outcome.groups, ...result.value.places],
            more: outcome.more === true || result.value.more === true,
            unreachable: [...outcome.unreachable, ...result.value.unreachable],
          }
        : {
            ...outcome,
            unreachable: [
              ...outcome.unreachable,
              { source: daemons[index].daemonId, reason: describe(result.reason) },
            ],
          },
    { groups: [], unreachable: [] }
  );
}

async function routeFindDaemon(input: FindInput, deps: FindWorkDeps) {
  const { daemon } = input;
  if (!daemon || input.localOnly) return { value: input };
  let result: FindResult;
  try {
    if (!deps.remote.list().some(({ daemonId }) => daemonId === daemon))
      throw new Error('Daemon unavailable');
    result = await findOnDaemon(daemon, input, deps);
  } catch (error) {
    return { reason: { places: [], unreachable: [{ source: daemon, reason: describe(error) }] } };
  }
  await deps.mirrorProjects?.(result.places);
  return { reason: result };
}

export function askRemotely(
  input: FindInput,
  deps: FindWorkDeps
): { pending: Promise<SourceOutcome> } {
  return { pending: findRemotely(input, deps) };
}

function clampTitle(work: PlaceGroup['work'][number]): PlaceGroup['work'][number] {
  const title =
    work.title.length > TITLE_BUDGET_CHARS
      ? `${work.title.slice(0, TITLE_BUDGET_CHARS)}…`
      : work.title;
  return { ...work, title, worker: work.worker ?? workerIdentity(work.ref, title) };
}

export function fitFindBudget(
  places: readonly PlaceGroup[],
  budget: number,
  from = '0.0',
  limit = places.length
): { places: PlaceGroup[]; more: boolean; cursor?: string } {
  const [startGroup, startItem] = from.split('.').map(Number);
  const kept: PlaceGroup[] = [];
  let used = 0;
  let cursor: string | undefined;
  for (let index = startGroup; index < places.length && !cursor; index++) {
    if (kept.length === limit) {
      cursor = `${index}.0`;
      break;
    }
    const group = places[index];
    const first = index === startGroup ? startItem : 0;
    const shell = { ...group, work: [] };
    const shellSize = JSON.stringify(shell).length;
    if (used + shellSize > budget) {
      cursor = `${index}.${first}`;
      break;
    }
    used += shellSize;
    const work: PlaceGroup['work'] = [];
    for (const [offset, item] of group.work.slice(first).map(clampTitle).entries()) {
      const size = JSON.stringify(item).length + 1;
      if (used + size > budget) {
        cursor = `${index}.${first + offset}`;
        break;
      }
      used += size;
      work.push(item);
    }
    kept.push({ ...shell, work });
  }
  const advanced = cursor !== undefined && cursor !== from;
  return { places: kept, more: cursor !== undefined, ...(advanced ? { cursor } : {}) };
}

export function ownPlacesFirst(
  groups: readonly PlaceGroup[],
  own: ReadonlySet<string>
): PlaceGroup[] {
  const mine = (group: PlaceGroup) =>
    (group.workspaces ?? [group.place]).some((place) => own.has(placeKey(place)));
  return [...groups.filter(mine), ...groups.filter((group) => !mine(group))];
}

export function combineFindResults(
  local: SourceOutcome,
  remote: SourceOutcome,
  input: FindInput,
  budget = FIND_RESULT_BUDGET_CHARS,
  own: ReadonlySet<string> = new Set()
): FindResult {
  const groups = [...local.groups, ...remote.groups];
  const since = input.since;
  const recent =
    since === undefined
      ? groups
      : groups.flatMap((group) => {
          const work = group.work.filter(({ lastActivityAt }) => lastActivityAt >= since);
          return work.length ? [{ ...group, work }] : [];
        });
  const searched = ownPlacesFirst(
    mergePlaceGroups(recent, Number.MAX_SAFE_INTEGER),
    input.id ? new Set() : own
  );
  const named = keepFindSession(searched, input.session);
  const merged = keepFindId(input.session && !input.id ? named.slice(0, 51) : named, input.id);
  const open =
    input.includeClosed || input.id
      ? merged
      : merged.map((group) => ({
          ...group,
          work: group.work.filter((work) => work.status !== 'stopped'),
        }));
  const fitted = fitFindBudget(open, budget, input.cursor, input.session ? 51 : input.limit);
  return {
    places: fitted.places,
    unreachable: [...local.unreachable, ...remote.unreachable],
    more: fitted.more || remote.more === true,
    ...(fitted.cursor ? { cursor: fitted.cursor } : {}),
    ...(input.session ? { session: findSessionVerdict(input.session, open, searched) } : {}),
  };
}

const runFindWork = (superpipe({})('work.find') as PipelineAPI)
  .input(['input', 'deps', 'budget', 'own'])
  .pipe(routeFindDaemon, ['input', 'deps'], 'result:result')
  .pipe(searchFindSession, 'input', 'input')
  .pipe(selectFindAdapters, ['input', 'deps'], 'adapters')
  .pipe(askRemotely, ['input', 'deps'], 'asked')
  .pipe(expandFindFolder, ['input', 'deps'], 'input')
  .pipe(toFindQuery, 'input', 'query')
  .pipe(readNamedFolder, ['input', 'deps'], 'named')
  .pipe(
    (adapters: WorkAdapter[], query: FindQuery, input: FindInput) =>
      input.localOnly && input.adapters?.length && !adapters.length
        ? {
            groups: [],
            unreachable: input.adapters.map((source) => ({
              source,
              reason: 'Adapter unavailable',
            })),
          }
        : findLocally(adapters, query),
    ['adapters', 'query', 'input'],
    'local'
  )
  .pipe(addNamedPlace, ['local', 'named', 'deps'], 'local')
  .pipe(
    async (local: SourceOutcome, input: FindInput) => ({
      ...local,
      groups: await identifyWorkspaces(local.groups, (folder) =>
        readWorkspaceIdentity(folder, input.folder === folder)
      ),
    }),
    ['local', 'input'],
    'local'
  )
  .pipe((asked: { pending: Promise<SourceOutcome> }) => asked.pending, 'asked', 'remote')
  .pipe(combineFindResults, ['local', 'remote', 'input', 'budget', 'own'], 'result')
  .pipe(
    async (result: FindResult, deps: FindWorkDeps) => {
      await deps.mirrorProjects?.(result.places);
      return result;
    },
    ['result', 'deps'],
    'result'
  )
  .endAsync('result') as (
  input: FindInput,
  deps: FindWorkDeps,
  budget: number,
  own: ReadonlySet<string>
) => Promise<FindResult>;

export function createFindWorkOperation(deps: FindWorkDeps) {
  return defineOperation({
    name: 'work.find',
    description: neoToolDescription('work.find'),
    inputSchema: FindWorkInputSchema,
    resultSchema: FindWorkResultSchema,
    policy: { safetyClass: 'read' },
    execute: (input, caller) =>
      runFindWork(
        input,
        deps,
        caller.source === 'mcp' ? FIND_AGENT_RESULT_BUDGET_CHARS : FIND_RESULT_BUDGET_CHARS,
        deps.ownPlaces?.(caller) ?? new Set()
      ),
  });
}
