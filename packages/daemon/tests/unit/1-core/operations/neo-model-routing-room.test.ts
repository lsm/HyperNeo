import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Provider } from '@hyperneo/shared/provider';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createModelRoutingPack } from '../../../../src/lib/neo/packs/model-routing/pack.ts';
import { type RankInput, rankLines } from '../../../../src/lib/neo/packs/model-routing/rank.ts';

const NOW = Date.parse('2026-11-16T12:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const line = (provider: string) => ({ provider, model: 'm', harness: 'hyperneo' });
const [A, B, C] = [line('a'), line('b'), line('c')];

const DAY = 24 * 60;

const used = (
  fiveHour: number | null,
  weekly: number | null,
  resetsIn = 180,
  weeklyDays: number | null = 5
) => ({
  readAt: NOW,
  result: {
    supported: true as const,
    provider: 'x',
    windows: [
      ...(fiveHour === null
        ? []
        : [{ label: '5 hours', used: fiveHour, limit: 100, resetAt: at(resetsIn) }]),
      ...(weekly === null
        ? []
        : [
            {
              label: '7 days',
              used: weekly,
              limit: 100,
              resetAt: weeklyDays === null ? null : at(weeklyDays * DAY),
            },
          ]),
    ],
  },
});

const rank = (usage: RankInput['usage'], extra: Partial<RankInput> = {}) =>
  rankLines({
    kind: 'general',
    candidates: [A, B, C],
    scope: {},
    prefs: { routes: [], rules: [] },
    holds: [],
    usage,
    availability: { a: 'ready', b: 'ready', c: 'ready' },
    now: NOW,
    byRoom: true,
    ...extra,
  });
const order = (ranking: ReturnType<typeof rank>) =>
  ranking.ranked.map((entry) => entry.line.provider);

const reasons = (ranking: ReturnType<typeof rank>) => ranking.ranked.map((entry) => entry.reason);
const weekly = (percent: number, days: number | null) => used(null, percent, 180, days);

describe('rankLines by room', () => {
  test('leads with the most weekly room per day left until the reset, and says why', () => {
    const ranking = rank({ a: weekly(73, 3.4), b: weekly(40, 5.8), c: weekly(63, 1.6) });
    expect(order(ranking)).toEqual(['c', 'b', 'a']);
    expect(reasons(ranking)).toEqual([
      'leads, most weekly room per day: 5 hours unknown, 7 days 63% used (23% a day for 1.6 days)',
      '5 hours unknown, 7 days 40% used (10% a day for 5.8 days)',
      '5 hours unknown, 7 days 73% used (8% a day for 3.4 days)',
    ]);
  });

  test('the 5-hour figure does not reorder lines under 90 percent', () => {
    expect(order(rank({ a: used(89, 20), b: used(1, 40) }, { candidates: [B, A] }))).toEqual([
      'a',
      'b',
    ]);
  });

  test('keeps the route order over weekly room', () => {
    const prefs = { routes: [{ kind: 'general', lines: [A, B] }], rules: [] };
    const ranking = rank({ a: used(89, 94), b: used(5, 5), c: used(1, 1) }, { prefs });
    expect(order(ranking)).toEqual(['a', 'b', 'c']);
    expect(ranking.ranked[0].reason).toStartWith('leads by the saved route order: ');
  });

  test.each([
    ['5-hour', used(90, 10), 'behind, 5-hour window at 90% or more: '],
    ['weekly', used(10, 95, 180, 0.1), 'behind, weekly window at 95% or more: '],
  ])('moves a line with a nearly full %s window behind the others', (_, full, why) => {
    const prefs = { routes: [{ kind: 'general', lines: [A, B] }], rules: [] };
    const ranking = rank({ a: full, b: used(50, 50) }, { candidates: [A, B], prefs });
    expect(order(ranking)).toEqual(['b', 'a']);
    expect(ranking.ranked[0].reason).toStartWith('leads, the only line not behind: ');
    expect(ranking.ranked[1].reason).toStartWith(why);
    expect(ranking.skipped).toEqual([]);
  });

  test('a nearly full 5-hour window that resets within 30 minutes does not push work away', () => {
    const ranking = rank({ a: used(95, 10, 30), b: used(30, 30) }, { candidates: [B, A] });
    expect(order(ranking)).toEqual(['a', 'b']);
    expect(ranking.ranked[0].reason).toContain(`5 hours 95% used (resets ${at(30)})`);
    expect(order(rank({ a: used(95, 10, 31), b: used(30, 30) }))).toEqual(['b', 'c', 'a']);
  });

  test('skips a line at 100 percent even when it resets soon', () => {
    expect(rank({ a: used(100, 10, 5) }, { candidates: [A] }).skipped).toEqual([
      { line: A, reason: 'usage exhausted' },
    ]);
  });

  test('places unknown usage as ordinary room between more and less room', () => {
    const ranking = rank({ b: weekly(63, 1.6), c: weekly(73, 3.4) });
    expect(order(ranking)).toEqual(['b', 'a', 'c']);
    expect(ranking.ranked[1].reason).toBe('usage unknown');
  });

  test('never puts a line first because its usage is unknown', () => {
    expect(order(rank({ b: weekly(73, 3.4), c: weekly(40, 5.8) }))).toEqual(['c', 'a', 'b']);
    const fiveHourOnly = rank({ a: used(0, null), b: weekly(80, 6) }, { candidates: [A, B] });
    expect(order(fiveHourOnly)).toEqual(['b', 'a']);
  });

  test('a line that cannot take work does not lift unknown usage above a usable one', () => {
    const ranking = rank(
      { b: weekly(73, 3.4), c: weekly(10, 2) },
      { availability: { a: 'ready', b: 'ready', c: 'not signed in' } }
    );
    expect(order(ranking)).toEqual(['b', 'a']);
  });

  test('reads a weekly window without a reset time as a full week', () => {
    const ranking = rank({ a: weekly(50, null), b: weekly(50, 6) }, { candidates: [A, B] });
    expect(order(ranking)).toEqual(['b', 'a']);
    expect(ranking.ranked[1].reason).toBe('5 hours unknown, 7 days 50% used (reset unknown)');
  });

  test.each([
    ['Weekly limit', 96, 'behind, weekly window at 95% or more: 5 hours unknown, Weekly limit 96%'],
    ['7-day quota', 96, 'behind, weekly window at 95% or more: 5 hours unknown, 7-day quota 96%'],
    ['7d limit', 96, 'behind, weekly window at 95% or more: 5 hours unknown, 7d limit 96%'],
    ['168h limit', 96, 'behind, weekly window at 95% or more: 5 hours unknown, 168h limit 96%'],
    ['5h limit', 91, 'behind, 5-hour window at 90% or more: 7 days unknown, 5h limit 91%'],
    [
      'Spark 5 hours',
      91,
      'behind, 5-hour window at 90% or more: 7 days unknown, Spark 5 hours 91%',
    ],
    ['15h limit', 96, '5 hours unknown, 7 days unknown, 15h limit 96%'],
  ])('reads the %s window a provider names its own way', (label, percent, reason) => {
    const other = used(null, null);
    other.result.windows.push({ label, used: percent, limit: 100, resetAt: at(2 * DAY) });
    expect(rank({ a: other }, { candidates: [A] }).ranked[0].reason).toStartWith(reason);
  });

  test('ranks a provider’s own weekly label by its room per day', () => {
    const kimi = used(null, null);
    kimi.result.windows.push({ label: 'Weekly limit', used: 50, limit: 100, resetAt: at(DAY) });
    expect(order(rank({ a: weekly(40, 5.8), b: kimi }, { candidates: [A, B] }))).toEqual([
      'b',
      'a',
    ]);
  });

  test('judges a line by its tightest weekly window', () => {
    const opus = used(5, 10);
    opus.result.windows.push({
      label: '7 days (Opus)',
      used: 80,
      limit: 100,
      resetAt: at(5 * DAY),
    });
    const ranking = rank({ a: opus, b: used(5, 50) }, { candidates: [A, B] });
    expect(order(ranking)).toEqual(['b', 'a']);
    expect(ranking.ranked[1].reason).toContain('7 days (Opus) 80% used (4% a day for 5.0 days)');
  });
});

describe('a saved route or rule that names a machine', () => {
  const here = line('a');
  const mini = { ...here, daemon: 'mini' };
  const machines = (prefs: RankInput['prefs']) =>
    rank(
      { a: weekly(10, 2), 'hyperneo@mini': weekly(60, 5) },
      { candidates: [here, mini], prefs, availability: { a: 'ready', 'hyperneo@mini': 'ready' } }
    );
  const anyMachine = { provider: 'a', model: 'm' };

  test('a route prefers the machine it names, and every machine when it names none', () => {
    const route = (daemon?: string) => ({
      routes: [{ kind: 'general', lines: [{ ...anyMachine, daemon }] }],
      rules: [],
    });
    expect(machines(route('mini')).ranked.map((entry) => entry.line)).toEqual([mini, here]);
    expect(machines(route()).ranked.map((entry) => entry.line)).toEqual([here, mini]);
  });

  test.each([
    ['mini', [here]],
    ['local', [mini]],
    [undefined, []],
  ])('a never rule naming %s excludes only what it names', (daemon, left) => {
    const ranking = machines({
      routes: [],
      rules: [{ line: { ...anyMachine, daemon }, never: {} }],
    });
    expect(ranking.ranked.map((entry) => entry.line)).toEqual(left);
  });
});

describe('neo.model.rank', () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
  });

  afterEach(() => db.close());

  const claude = { provider: 'anthropic', model: 'opus' };
  const desktop = { ...claude, harness: 'claude-desktop' };
  const adapters = (fiveHour: number | 'unknown', status = 'ok') => ({
    ok: true,
    value: [
      {
        id: 'claude-desktop',
        capabilities: [],
        health: {
          status,
          reason: 'synthetic',
          clientVersions: {},
          checkedAt: NOW,
          unverifiedVersion: false,
        },
        usage: {
          fiveHour: fiveHour === 'unknown' ? fiveHour : { usedPercent: fiveHour, resetAt: at(180) },
          weekly: fiveHour === 'unknown' ? fiveHour : { usedPercent: 10, resetAt: at(3000) },
          ...(fiveHour === 'unknown' ? { reason: 'No matching login.' } : {}),
          checkedAt: NOW,
        },
      },
    ],
  });
  const pack = (machines: Record<string, unknown>) =>
    createModelRoutingPack({
      database: () => db,
      provider: () =>
        ({
          isAvailable: async () => true,
          getUsage: async () => used(99, 99).result,
        }) as unknown as Provider,
      workAdapters: async (daemon) => machines[daemon ?? 'here'] ?? null,
      now: () => NOW,
    });
  const invoke = (machines: Record<string, unknown>, lines: unknown[]) =>
    pack(machines).operations![0].execute(
      { kind: 'general', lines },
      { source: 'internal', role: 'neo' }
    );

  test('judges the Claude login on each machine on its own, never by provider', async () => {
    const lines = [desktop, { ...desktop, daemon: 'mini' }, { ...claude, harness: 'hyperneo' }];
    expect(await invoke({ here: adapters(92), mini: adapters(20) }, lines)).toEqual({
      ranked: [
        {
          line: lines[1],
          reason:
            'leads, the only line not behind: 5 hours 20% used, 7 days 10% used (43% a day for 2.1 days)',
        },
        {
          line: lines[0],
          reason:
            'behind, 5-hour window at 90% or more: 5 hours 92% used, 7 days 10% used (43% a day for 2.1 days)',
        },
        {
          line: lines[2],
          reason:
            'behind, weekly window at 95% or more: 5 hours 99% used, 7 days 99% used (0% a day for 5.0 days)',
        },
      ],
      skipped: [],
      exhausted: false,
    });
  });

  test('reads a line that names this machine as local as a line here', async () => {
    const here = { ...desktop, daemon: 'local' };
    expect(await invoke({ here: adapters(20) }, [here])).toMatchObject({
      ranked: [
        { line: desktop, reason: '5 hours 20% used, 7 days 10% used (43% a day for 2.1 days)' },
      ],
      skipped: [],
    });
  });

  test('never borrows another login’s figures when a machine has none', async () => {
    const lines = [
      desktop,
      { provider: 'anthropic-codex', model: 'gpt', harness: 'codex-desktop' },
      { ...claude, harness: 'hyperneo', daemon: 'mini' },
    ];
    const here = adapters('unknown');
    here.value.push({ id: 'codex-desktop', capabilities: [] } as never);
    const mini = { ok: true, value: [{ id: 'hyperneo', capabilities: [] }] };
    expect(await invoke({ here, mini }, lines)).toMatchObject({
      ranked: [
        { line: lines[0], reason: 'usage unknown: No matching login.' },
        { line: lines[1], reason: 'usage unknown' },
        { line: lines[2], reason: 'usage unknown' },
      ],
    });
  });

  test('skips a driver that is unwell, missing or on a machine that does not answer', async () => {
    const lines = [desktop, { ...desktop, harness: 'claude-code' }, { ...desktop, daemon: 'away' }];
    expect(await invoke({ here: adapters(20, 'degraded') }, lines)).toMatchObject({
      skipped: [
        { line: lines[0], reason: 'driver degraded: synthetic' },
        { line: lines[1], reason: 'not configured' },
        { line: lines[2], reason: 'availability unknown' },
      ],
      exhausted: true,
    });
  });
});
