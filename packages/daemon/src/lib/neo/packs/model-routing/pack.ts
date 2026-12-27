import { readAccess, type Access } from '../../../providers/usage-access.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import type { ModelInfo } from '@hyperneo/shared';
import type { Provider } from '@hyperneo/shared/provider';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { WorkAdaptersResultSchema } from '../../../drivers/work-operations.ts';
import { usageLimitReset } from '../../../drivers/driver-limit.ts';
import { workStartConfiguration } from '../../../drivers/start-configuration.ts';
import type { WorkAdapter } from '../../../drivers/types.ts';
import { fitThinking, THINKING } from '@hyperneo/shared/thinking';
import { usableModels } from '../../../usable-models.ts';
import { findInModels } from '../../../model-service.ts';
import { defineOperation } from '../../../operations/registry.ts';
import { readProviderUsage } from '../../../rpc-handlers/family-operations/settings.ts';
import type { NeoAttentionEvent } from '../../attention/decide.ts';
import {
  type NeoLine,
  type NeoLineRanking,
  type NeoLineScope,
  type NeoPack,
  type NeoPackBrief,
  type NeoPackPreferenceDeclaration,
  THIS_MACHINE,
} from '../../pack-contract.ts';
import { getNeoPackPreference } from '../../preferences.ts';
import {
  type Cooldown,
  type HeldTodo,
  heldTodos,
  MODEL_ROUTING_PACK,
  type RankedHold,
  readCooldowns,
  readStoredPreferences,
  recordHeldLines,
  type ToldHold,
  waitsOnSomeone,
} from './cooldowns.ts';
import { DEFAULT_ON_HOLD, type HoldRule } from './held.ts';
import { DEFAULT_EFFORT, type EffortPolicy, type JudgeInput, type judgeModel } from './judge.ts';
import {
  type Availability,
  type ModelTier,
  type Choice,
  fitCandidate,
  type LineHold,
  type LineRule,
  loginOf,
  type RankInput,
  type Route,
  names,
  planReading,
  rankLines,
  routingRecord,
  routeFor,
  type UsageReading,
  USAGE_STALE_MS,
  usageCurrent,
  usesProviderLogin,
} from '@hyperneo/shared/usage-routing';

const LINE_HELD = `${MODEL_ROUTING_PACK}.line_held`;

const listPreference = (
  kind: 'modelTiers' | 'routes' | 'lineRules' | 'holdRules',
  en: string,
  zh: string,
  value: readonly unknown[] = []
): NeoPackPreferenceDeclaration => ({
  label: { en, 'zh-Hans': zh },
  question: { en, 'zh-Hans': zh },
  valueLabels: {},
  valueDescriptions: {},
  scope: 'global',
  type: { kind },
  default: value,
  ask: en,
});

const preferences = {
  modelTiers: listPreference('modelTiers', 'Which tier should each model use?', 'Model tiers'),
  routes: listPreference(
    'routes',
    'Which lines does each kind of work prefer?',
    '各类工作优先用哪些模型线路？'
  ),
  rules: listPreference('lineRules', 'Where may each line be used?', '每条线路可以用在哪里？'),
  onHold: listPreference(
    'holdRules',
    'When a worker is held on a line, how long should it wait before Neo hears?',
    '工作者被某条线路挡住时，等多久再告诉 Neo？',
    DEFAULT_ON_HOLD
  ),
  effort: {
    label: { en: 'Thinking effort', 'zh-Hans': '思考等级' },
    question: {
      en: 'Which thinking effort should automatic routing start from?',
      'zh-Hans': '自动选择线路时，从哪个思考等级开始？',
    },
    valueLabels: {},
    valueDescriptions: {},
    scope: 'global',
    type: { kind: 'effortPolicy' },
    default: DEFAULT_EFFORT,
    ask: 'Which thinking effort should automatic routing start from, may harder or riskier work raise it, and which levels are never used?',
  } satisfies NeoPackPreferenceDeclaration,
};

export const MODEL_ROUTING_PACK_BRIEF: NeoPackBrief = {
  id: MODEL_ROUTING_PACK,
  describe:
    'Ranks model lines (provider, model, harness, effort) for a kind of work by the human’s routes and rules, current holds, usage and sign-in.',
};

export interface ModelRoutingDeps {
  database: () => Database;
  provider: (providerId: string) => Provider | undefined;
  models?: () => readonly ModelInfo[];
  startModels?: (
    adapter: string
  ) => ReturnType<NonNullable<WorkAdapter['startModels']>> | undefined;
  check?: (line: NeoLine) => Promise<boolean>;
  daemons?: () => readonly string[];
  workAdapters?: (daemon?: string, startFor?: string) => Promise<unknown>;
  now?: () => number;
  readDeadlineMs?: number;
  judge: (input: JudgeInput) => ReturnType<typeof judgeModel>;
}

const placedLine = ({ daemon, ...line }: NeoLine): NeoLine =>
  daemon === undefined || daemon === THIS_MACHINE ? line : { ...line, daemon };

const READ_DEADLINE_MS = 3_000;
const ADAPTERS_DEADLINE_MS = 50_000;

const Line = z.object({
  harness: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: z.string().min(1).optional(),
  daemon: z.string().min(1).optional(),
});
const RankLinesInput = z.object({
  kind: z.string().min(1),
  lines: z
    .array(Line)
    .min(1)
    .meta({
      examples: [[{ harness: 'claude-desktop', provider: 'anthropic', model: 'claude-opus-5-5' }]],
    }),
  repo: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
});
const ResultLine = Line.partial({ harness: true });
const Places = z
  .array(
    z.object({
      line: ResultLine.extend({
        routedAs: ResultLine.optional(),
        unsized: z.boolean().optional(),
      }),
      reason: z.string().optional(),
    })
  )
  .readonly();
const UsageRow = z.object({
  login: z.string(),
  known: z.boolean(),
  windows: z.array(
    z.object({
      label: z.string(),
      percentUsed: z.number(),
      daysToReset: z.number().nullable(),
      percentPerDay: z.number().nullable(),
      projectedPercentAtReset: z.number().nullable(),
      daysToExhaustion: z.number().nullable(),
      runsOutBeforeReset: z.boolean().nullable(),
    })
  ),
  runsOutBeforeReset: z.boolean().nullable(),
  projectedPercentAtReset: z.number().nullable(),
});
const RankLinesResult = z.union([
  z.object({
    ranked: Places,
    skipped: Places,
    exhausted: z.boolean(),
    usage: z.array(UsageRow).readonly().optional(),
    rankingId: z.string().optional(),
  }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);

const LIMIT_RESET_MARGIN_MS = 60_000;

type StartInput = Parameters<NonNullable<NeoPack['rankStart']>>[0];
type StartOutput = Awaited<ReturnType<NonNullable<NeoPack['rankStart']>>>;

type Adapters = Extract<z.infer<typeof WorkAdaptersResultSchema>, { ok: true }>['value'];

function driverAccess(line: NeoLine, adapters: Adapters | null, readAt: number) {
  const adapter = adapters?.find((entry) => entry.id === (line.harness ?? 'hyperneo'));
  const health = adapter?.health;
  const availability: Availability = !adapters
    ? 'availability unknown'
    : !adapter
      ? 'not configured'
      : health && health.status !== 'ok'
        ? `driver ${health.status}: ${health.reason}`
        : 'ready';
  if (availability === 'ready' && line.daemon && adapter?.id === 'hyperneo' && adapter.providers) {
    const facts = adapter.providers.find((entry) => entry.provider === line.provider);
    const reading: UsageReading | undefined = facts?.windows
      ? {
          readAt,
          result: { supported: true, provider: line.provider, windows: facts.windows },
        }
      : undefined;
    return { availability: facts?.availability ?? ('not configured' as const), reading };
  }
  const usage = adapter?.usage;
  if (!usage) return { availability };
  const reading = planReading(line.provider, usage, readAt);
  return { availability, reading };
}

function within<T>(promise: Promise<T>, ms: number, expired: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(expired), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const readPreference = (db: Database, key: keyof typeof preferences) =>
  getNeoPackPreference(db, MODEL_ROUTING_PACK, { kind: 'global', key: '' }, key)?.value ??
  preferences[key].default;

function readPrefs(db: Database): RankInput['prefs'] {
  return {
    routes: readPreference(db, 'routes') as Route[],
    rules: readPreference(db, 'rules') as LineRule[],
  };
}

function workOf(named: string | null): { kind: string; scope: NeoLineScope } {
  const facts = (named ? JSON.parse(named) : {}) as Record<string, unknown>;
  return {
    kind: typeof facts.workKind === 'string' ? facts.workKind : 'general',
    scope: typeof facts.repository === 'string' ? { repo: facts.repository } : {},
  };
}

function lineHolds(cooldowns: readonly Cooldown[]): LineHold[] {
  return cooldowns.flatMap((row) => {
    const { provider, model, reason, retryAt } = row;
    const waiting = waitsOnSomeone(row) || typeof retryAt !== 'number';
    return typeof provider === 'string' && typeof model === 'string'
      ? [
          {
            provider,
            model,
            ...(typeof reason === 'string' ? { reason } : {}),
            ...(typeof retryAt === 'number' ? { retryAt } : {}),
            ...(waiting ? { waiting } : {}),
          },
        ]
      : [];
  });
}

export function createModelRoutingPack(deps: ModelRoutingDeps): NeoPack {
  const now = deps.now ?? Date.now;
  const deadline = deps.readDeadlineMs ?? READ_DEADLINE_MS;
  const readings = new Map<string, UsageReading>();
  type Automatic = {
    automatic: true;
    providerPinned?: true;
    providerNamed?: true;
    judgeTokens?: { input: number; output: number };
  };
  const rankings = new Map<
    string,
    { ranking: NeoLineRanking; at: number; automatic?: Automatic }
  >();
  const providers = (candidates: readonly NeoLine[]) => [
    ...new Set(candidates.map((line) => line.provider)),
  ];

  const inflight = new Map<string, { read: Promise<void>; since: number }>();
  const owners = new Map<string, Omit<Access, 'availability'>>();
  const refresh = (id: string) => {
    const running = inflight.get(id);
    if (running && now() - running.since <= USAGE_STALE_MS) return running.read;
    const entry = { read: Promise.resolve(), since: now() };
    entry.read = readProviderUsage({ providerId: id }, deps)
      .then((result) => {
        if (result && inflight.get(id) === entry) readings.set(id, { result, readAt: now() });
      })
      .catch(() => {})
      .finally(() => {
        if (inflight.get(id) === entry) inflight.delete(id);
      });
    inflight.set(id, entry);
    return entry.read;
  };

  const readUsage = async (candidates: readonly NeoLine[], access: Record<string, Access>) => {
    for (const id of providers(candidates)) {
      const seen = access[id];
      const known = owners.get(id);
      const account = seen?.account ?? known?.account;
      const extraCredits = seen?.extraCredits ?? known?.extraCredits;
      if (
        known &&
        known.owner === seen?.owner &&
        known.account === account &&
        known.extraCredits === extraCredits
      )
        continue;
      readings.delete(id);
      inflight.delete(id);
      owners.set(id, { owner: seen?.owner, account, extraCredits });
    }
    const stale = providers(candidates).filter((id) => !usageCurrent(readings.get(id), now()));
    await Promise.all(stale.map((id) => within(refresh(id), deadline, undefined)));
    return Object.fromEntries(readings);
  };

  const readAccesses = async (candidates: readonly NeoLine[]) =>
    Object.fromEntries(
      await Promise.all(
        providers(candidates).map(async (id) => {
          const owner = deps.provider(id);
          const access = await within(
            readAccess(owner).catch((): Access => ({ availability: 'not configured', owner })),
            deadline,
            { availability: 'availability unknown', owner }
          );
          return [id, access] as const;
        })
      )
    );

  const readAdapters = async (
    daemon: string | undefined,
    automatic: boolean,
    startFor?: string
  ) => {
    const reply = await within(
      Promise.resolve(deps.workAdapters?.(daemon, startFor)).catch(() => null),
      automatic ? deadline : (deps.readDeadlineMs ?? ADAPTERS_DEADLINE_MS),
      null
    );
    const parsed = WorkAdaptersResultSchema.safeParse(reply).data;
    return parsed?.ok ? parsed.value : null;
  };

  const readDrivers = async (
    candidates: readonly NeoLine[],
    task?: Parameters<typeof sizeRanking>[1]
  ) => {
    const lines = candidates.filter((line) => !usesProviderLogin(line));
    const hyperneo = new Set(
      lines
        .filter((line) => !line.harness || line.harness === 'hyperneo')
        .map((line) => line.daemon)
    );
    const machines = new Map(
      [...new Set(lines.map((line) => line.daemon))].map(
        (daemon) =>
          [
            daemon,
            (daemon && task?.peers?.get(daemon)) ||
              readAdapters(daemon, !!task?.catalog, hyperneo.has(daemon) ? 'hyperneo' : undefined),
          ] as const
      )
    );
    return Promise.all(
      lines.map(async (line) => ({
        login: loginOf(line),
        ...driverAccess(line, await machines.get(line.daemon)!, now()),
      }))
    );
  };
  type Drivers = Awaited<ReturnType<typeof readDrivers>>;

  const sizeRanking = async (
    input: RankInput,
    task:
      | {
          catalog?: Choice['models'];
          pinned?: 'model' | 'effort';
          named?: boolean;
          peers?: Map<string, Adapters>;
        }
      | undefined
  ) => {
    if (!task) return rankLines(input);
    const models = deps.models?.() ?? [];
    const tiers = readPreference(deps.database(), 'modelTiers') as ModelTier[];
    const id = ({ provider, model }: NeoLine) =>
      findInModels(
        models.filter((m) => m.provider === provider),
        model
      )?.id;
    const canonical = <T extends NeoLine>(line: T) => ({ ...line, model: id(line) ?? line.model });
    const catalogPrefs = {
      routes: input.prefs.routes.map((route) => ({
        ...route,
        lines: route.lines.map(canonical),
      })),
      rules: input.prefs.rules.map((rule) => ({ ...rule, line: canonical(rule.line) })),
    };
    const choice: Choice = {
      ...input,
      ...task,
      keepSpent: task.named,
      models: task.catalog ?? models,
      tiers: tiers.map((entry) => ({ ...entry, id: id(entry) })),
      catalogPrefs,
      retainAlternatives: !!task.catalog,
      prefs: task.catalog ? catalogPrefs : input.prefs,
    };
    return rankLines({
      ...choice,
      candidates:
        task.pinned === 'model'
          ? choice.candidates.map((line) => fitCandidate(line, choice))
          : task.catalog
            ? choice.candidates
            : choice.candidates.map((line) => ({ ...line, catalogId: id(line) })),
    });
  };

  const remember = <T extends NeoLineRanking>(ranking: T, automatic?: Automatic) => {
    const rankingId = crypto.randomUUID();
    for (const [id, kept] of rankings) if (now() - kept.at > USAGE_STALE_MS) rankings.delete(id);
    rankings.set(rankingId, { ranking, at: now(), automatic });
    return { ...ranking, rankingId };
  };

  const namedProviderWarning = async (
    input: StartInput,
    ranking: NeoLineRanking,
    provider: string
  ) => {
    const first = ranking.ranked[0]?.line;
    const row = first && ranking.usage?.find((entry) => entry.login === loginOf(first));
    const spent = row?.windows.some((window) => window.percentUsed >= 100);
    if (!row || !(row.runsOutBeforeReset || spent)) return undefined;
    const alternative = await startRank(
      {
        ...input,
        target: { ...input.target, provider: undefined, model: undefined, effort: undefined },
      },
      false
    );
    const others =
      'rankingId' in alternative
        ? (rankings.get(alternative.rankingId)?.ranking.ranked ?? []).map(
            (entry) => entry.line.provider
          )
        : [];
    const going = [...new Set(others.filter((id) => id !== provider))].slice(0, 3);
    return `${provider} usage is low: ${spent ? 'a window is used up' : `at this pace it runs out before its reset (${Math.round(row.projectedPercentAtReset ?? 0)}% of the window by then)`}. Used as named. Other work is going to ${going.length ? going.join(', ') : 'no other provider'}.`;
  };

  const rank = (superpipe({})('neo.model.rank') as PipelineAPI)
    .input(['kind', 'candidates', 'scope', 'byRoom', 'task'])
    .pipe(() => readPrefs(deps.database()), 'kind', 'prefs')
    .pipe(() => readCooldowns(deps.database()), 'kind', 'cooldowns')
    .pipe(lineHolds, 'cooldowns', 'holds')
    .pipe(
      (candidates: readonly NeoLine[]) => candidates.filter(usesProviderLogin),
      'candidates',
      'own'
    )
    .pipe(readAccesses, 'own', 'access')
    .pipe(readUsage, ['own', 'access'], 'providerUsage')
    .pipe(readDrivers, ['candidates', 'task'], 'drivers')
    .pipe(
      (access: Record<string, Access>, drivers: Drivers) =>
        Object.fromEntries([
          ...Object.entries(access).map(([id, entry]) => [id, entry.availability]),
          ...drivers.map((driver) => [driver.login, driver.availability]),
        ]),
      ['access', 'drivers'],
      'availability'
    )
    .pipe(
      (providerUsage: RankInput['usage'], drivers: Drivers): RankInput['usage'] => ({
        ...providerUsage,
        ...Object.fromEntries(drivers.map((driver) => [driver.login, driver.reading])),
      }),
      ['providerUsage', 'drivers'],
      'usage'
    )
    .pipe(() => now(), 'kind', 'now')
    .pipe(
      (
        kind: string,
        candidates: readonly NeoLine[],
        scope: NeoLineScope,
        prefs: RankInput['prefs'],
        holds: LineHold[],
        usage: RankInput['usage'],
        available: RankInput['availability'],
        at: number,
        byRoom: boolean
      ) =>
        ({
          kind,
          candidates,
          scope,
          prefs,
          holds,
          usage,
          availability: available,
          now: at,
          byRoom,
        }) satisfies RankInput,
      ['kind', 'candidates', 'scope', 'prefs', 'holds', 'usage', 'availability', 'now', 'byRoom'],
      'facts'
    )
    .pipe(sizeRanking, ['facts', 'task'], 'ranking')
    .endAsync('ranking') as (
    kind: string,
    candidates: readonly NeoLine[],
    scope: NeoLineScope,
    byRoom: boolean,
    task?: Parameters<typeof sizeRanking>[1]
  ) => Promise<NeoLineRanking>;

  const scan = (superpipe({})('model-routing.line-held') as PipelineAPI)
    .input(['now'])
    .pipe(() => readCooldowns(deps.database()), 'now', 'cooldowns')
    .pipe(heldTodos, ['cooldowns', 'now'], 'held')
    .pipe(() => readStoredPreferences(deps.database(), ['onHold', 'routes']), 'now', 'stored')
    .pipe(
      (stored: Record<string, unknown>) =>
        (stored.onHold ?? preferences.onHold.default) as HoldRule[],
      'stored',
      'rules'
    )
    .pipe(
      (stored: Record<string, unknown>) => (stored.routes ?? preferences.routes.default) as Route[],
      'stored',
      'routes'
    )
    .pipe(
      (held: HeldTodo[], routes: Route[]) => {
        const rankings = new Map<string, Promise<NeoLineRanking>>();
        return Promise.all(
          held.map(async (entry) => {
            const { kind, scope } = workOf(entry.todo.named);
            const route = routeFor(routes, kind, scope);
            const others = (route?.lines ?? [])
              .filter((line) => !names(line, entry.hold.line))
              .map(placedLine);
            const key = JSON.stringify([kind, scope, entry.hold.line]);
            if (!rankings.has(key)) rankings.set(key, rank(kind, others, scope, false));
            const ranking = await rankings.get(key)!;
            return {
              ...entry,
              ranking: { ...ranking, exhausted: !!route && ranking.ranked.length === 0 },
            };
          })
        );
      },
      ['held', 'routes'],
      'ranked'
    )
    .pipe(
      (ranked: RankedHold[], rules: HoldRule[], at: number) =>
        ranked.length ? recordHeldLines(deps.database(), { ranked, rules, now: at }) : [],
      ['ranked', 'rules', 'now'],
      'told'
    )
    .pipe(
      (told: ToldHold[]): NeoAttentionEvent[] =>
        told.map(({ todoId, since, text }) => ({
          kind: LINE_HELD,
          subject: { type: 'todo', id: todoId },
          since,
          facts: { text },
        })),
      'told',
      'events'
    )
    .endAsync('events') as (now: number) => Promise<NeoAttentionEvent[]>;

  const sent = (event: NeoAttentionEvent) =>
    deps.database().run(
      `UPDATE pack_facts SET value_json = json_set(value_json, '$.sent', json('true'))
       WHERE todo_id = ? AND pack = '${MODEL_ROUTING_PACK}' AND key = 'told'
         AND json_extract(value_json, '$.since') = ?`,
      event.subject.id,
      event.since
    );

  const startRank = async (
    { draft, target, scope: placement, providerNamed }: StartInput,
    withJudge: boolean
  ): Promise<StartOutput> => {
    const repo =
      placement.repo ??
      (typeof draft.named?.repository === 'string' ? draft.named.repository : undefined);
    const scope = { ...placement, repo: repo?.replace(/^github\.com\//i, '') };
    const { named } = draft;
    const kind = typeof named?.workKind === 'string' ? named.workKind : 'general';
    const effortPolicy = readPreference(deps.database(), 'effort') as EffortPolicy;
    const effort = effortPolicy.default;
    const { adapter: harness, provider, model, place } = target;
    const automatic = !model && !target.effort;
    const ids = place?.daemon
      ? [place.daemon]
      : !place && !scope.repo && !model && !target.effort
        ? [...new Set(deps.daemons?.())].filter((id) => id !== THIS_MACHINE)
        : [];
    const pending = Promise.all(
      ids.map(async (id) => [id, await readAdapters(id, true, harness)] as const)
    );
    const lookup = !place?.daemon && provider ? deps.startModels?.(harness) : undefined;
    const native = lookup
      ? await within(
          lookup.catch(() => undefined),
          deadline,
          undefined
        )
      : undefined;
    const unread = !!lookup && !native;
    const selectedModel =
      native && model ? workStartConfiguration.select({ model }, native) : { model };
    if ('ok' in selectedModel) return { reason: selectedModel.detail };
    const models =
      place?.daemon || native || (!provider && harness !== 'hyperneo')
        ? []
        : usableModels(deps.models?.() ?? [], provider);
    const local: Choice['models'] = native
      ? [...native]
          .sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault))
          .map((row) => ({
            provider: provider!,
            id: row.id,
            alias: row.id,
            codexReasoning: { levels: [...row.efforts], defaultLevel: '' },
          }))
      : models;
    const routes = routeFor(readPrefs(deps.database()).routes, kind, scope)?.lines ?? [];
    const candidates: NeoLine[] = [];
    const peers = new Map<string, Adapters>();
    const catalog = [...local];
    for (const [id, adapters] of await pending) {
      const adapter = adapters?.find((entry) => entry.id === harness);
      if (!adapters || !adapter?.identity || !adapter.capabilities.includes('start')) continue;
      if (harness === 'hyperneo' && !adapter.providers && !place) continue;
      const fixed = adapter.identity.fixedProvider;
      if (fixed && provider && fixed !== provider) continue;
      peers.set(id, adapters);
      const remote = adapter.startModels
        ?.filter((row) => !(provider ?? fixed) || row.provider === (provider ?? fixed))
        .sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault))
        .map((row) => ({
          provider: row.provider,
          id: row.id,
          alias: row.id,
          tier: row.tier,
          codexReasoning: { levels: row.efforts, defaultLevel: '' },
        }));
      for (const row of remote ?? []) catalog.push({ ...row, daemon: id });
    }
    for (const row of catalog) {
      const daemon = row.daemon;
      const line = { harness, daemon, provider: row.provider, model: row.id };
      const resolve = (name: string) =>
        findInModels(
          models.filter((m) => m.provider === row.provider),
          name
        )?.id ?? name;
      if (selectedModel.model && resolve(selectedModel.model) !== row.id) continue;
      const saved = routes.find((entry) =>
        names({ ...entry, model: resolve(entry.model), effort: undefined }, line)
      );
      const levels = row.effortLevels ?? row.codexReasoning?.levels;
      const requested =
        target.effort ??
        (saved?.effort && (!levels?.length || levels.includes(saved.effort))
          ? saved.effort
          : undefined);
      const published = THINKING.filter(
        (value) => levels?.includes(value) && !effortPolicy.never.includes(value)
      );
      const efforts = requested
        ? [requested]
        : !levels?.length
          ? [effort]
          : automatic
            ? published
            : [fitThinking(effort, published, 'up')];
      const pairs = efforts.flatMap((selected) =>
        selected && (!levels?.length || levels.includes(selected))
          ? [{ ...line, effort: selected }]
          : []
      );
      const preferred =
        !daemon && !native && deps.provider(row.provider)?.getModelForTier?.('default');
      const at =
        preferred && resolve(preferred) === row.id
          ? candidates.findIndex(
              (entry) => entry.provider === row.provider && entry.daemon === daemon
            )
          : -1;
      if (at < 0) candidates.push(...pairs);
      else candidates.splice(at, 0, ...pairs);
    }
    if (automatic && harness === 'codex-desktop' && (native || unread))
      for (const entry of readPreference(deps.database(), 'modelTiers') as ModelTier[]) {
        const line = { harness, provider: entry.provider, model: entry.model, effort };
        if (
          entry.provider === provider &&
          !catalog.some((row) => row.id === entry.model) &&
          (await deps.check?.(line).catch(() => false))
        )
          candidates.push(line);
      }
    const daemon = place?.daemon;
    const pinnedPeer = daemon
      ? peers.get(daemon)?.find((entry) => entry.id === harness)
      : undefined;
    if (
      pinnedPeer
        ? !pinnedPeer.startModels
        : !daemon && !local.length && harness !== 'hyperneo' && !native
    ) {
      const required = provider ?? pinnedPeer?.identity?.fixedProvider;
      for (const entry of routes) {
        const line = {
          harness,
          daemon,
          provider: entry.provider,
          model: entry.model,
          effort: target.effort ?? entry.effort ?? effort,
        };
        if (
          (required && required !== line.provider) ||
          (model && model !== line.model) ||
          !names(entry, line)
        )
          continue;
        candidates.push(line);
      }
    }
    const ranked = await rank(kind, candidates, scope, true, {
      catalog,
      peers,
      pinned: target.effort ? 'effort' : model ? 'model' : undefined,
      named: !!providerNamed,
    });
    let ranking = ranked;
    let judgeTokens;
    if (withJudge && automatic && ranked.ranked.length) {
      const harder = draft.named?.routing as
        | { line?: unknown; harder?: { report?: string } }
        | undefined;
      const pick = await deps
        .judge({
          task: {
            kind,
            title: draft.title ?? '',
            instruction: draft.instruction ?? '',
            doneWhen: draft.doneWhen,
            estimate: draft.estimate,
            plan: draft.plan,
            producesFollowUp: draft.producesFollowUp,
            repo: scope.repo,
            ...(harder?.harder
              ? { harder: { line: harder.line, report: harder.harder.report } }
              : {}),
          },
          ranking: ranked,
          routes: readPrefs(deps.database()).routes,
          scope,
          catalog: [...(deps.models?.() ?? []), ...catalog] as ModelInfo[],
          tiers: readPreference(deps.database(), 'modelTiers') as ModelTier[],
          effort: effortPolicy,
        })
        .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
      if (pick instanceof Error) {
        const resetAt = usageLimitReset(pick.message, now());
        return {
          reason: pick.message,
          ...(resetAt === null ? {} : { retryAt: resetAt + LIMIT_RESET_MARGIN_MS }),
        };
      }
      const chosen = ranked.ranked[pick.line - 1]!;
      ranking = {
        ...ranked,
        ranked: [
          { line: chosen.line, reason: pick.reason },
          ...ranked.ranked.filter((entry) => entry !== chosen),
        ],
      };
      const before = (draft.named?.routing as Automatic | undefined)?.judgeTokens;
      judgeTokens = {
        input: (before?.input ?? 0) + pick.usage.input,
        output: (before?.output ?? 0) + pick.usage.output,
      };
    }
    const first = ranking.ranked[0]?.line;
    if (!first?.effort)
      return {
        reason: `identity_required: no eligible start line for ${harness} (${ranking.skipped[0]?.reason ?? (unread ? 'the model list could not be read, so no model was offered; retry once the app server answers or save a route or tier' : 'no matching models')}).`,
      };
    const warning =
      withJudge && provider && providerNamed
        ? await namedProviderWarning({ draft, target, scope: placement }, ranking, provider)
        : undefined;
    return {
      ...(warning ? { warning } : {}),
      ...(first.daemon && !place
        ? { place: { machine: first.daemon, daemon: first.daemon, name: 'Home' } }
        : {}),
      provider: first.provider,
      model: selectedModel.model ?? first.model,
      effort: first.effort,
      rankingId: remember(
        ranking,
        automatic
          ? {
              automatic: true,
              ...(provider ? { providerPinned: true } : {}),
              ...(providerNamed ? { providerNamed: true } : {}),
              judgeTokens,
            }
          : undefined
      ).rankingId,
    };
  };

  return {
    ...MODEL_ROUTING_PACK_BRIEF,
    preferences,
    routeLines: (kind, scope) =>
      routeFor(readPrefs(deps.database()).routes, kind, scope)?.lines ?? [],
    rankLines: (kind, candidates, scope) => {
      const { routes, rules } = readPrefs(deps.database());
      return routes.length || rules.length || scope.checked
        ? rank(kind, candidates, scope, true)
        : { ranked: candidates.map((line) => ({ line })), skipped: [], exhausted: false };
    },
    rankStart: (input) => startRank(input, true),
    routingFor: ({ rankingId, draft, target }) => {
      const kept = rankingId ? rankings.get(rankingId) : undefined;
      const current = kept && now() - kept.at <= USAGE_STALE_MS ? kept.ranking : null;
      const record = routingRecord(draft, target, current);
      return record && current && kept?.automatic ? { ...record, ...kept.automatic } : record;
    },
    operations: [
      defineOperation({
        name: 'neo.model.rank',
        description: neoToolDescription('neo.model.rank'),
        inputSchema: RankLinesInput,
        resultSchema: RankLinesResult,
        policy: { safetyClass: 'read', roles: ['neo'] },
        execute: async ({ kind, lines, repo, projectId }) =>
          remember(await rank(kind, lines.map(placedLine), { repo, projectId }, true, {})),
      }),
    ],
    attention: {
      kinds: [
        {
          id: LINE_HELD,
          decide: () => 3,
          render: ({ facts }) => String(facts.text),
          sent,
        },
      ],
      scan,
    },
    instructions: () => null,
  };
}
