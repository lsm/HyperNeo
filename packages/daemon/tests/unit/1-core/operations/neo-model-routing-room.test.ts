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

const used = (fiveHour: number | null, weekly: number | null, resetsIn = 180) => ({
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
        : [{ label: '7 days', used: weekly, limit: 100, resetAt: at(3000) }]),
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

describe('rankLines by room', () => {
  test('puts the most room first among lines allowed equally, and says why', () => {
    const ranking = rank({ a: used(60, 20), b: used(10, 40), c: used(5, 5) });
    expect(order(ranking)).toEqual(['c', 'b', 'a']);
    expect(ranking.ranked[1].reason).toBe('5 hours 10% used, 7 days 40% used');
  });

  test('keeps the route order while both lines are under 70 percent', () => {
    const prefs = { routes: [{ kind: 'general', lines: [A, B] }], rules: [] };
    expect(order(rank({ a: used(60, 20), b: used(5, 5), c: used(1, 1) }, { prefs }))).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  test.each([
    ['5-hour', used(70, 10)],
    ['weekly', used(10, 70)],
  ])('moves a line at 70 percent of its %s window behind the others, still usable', (_, full) => {
    const prefs = { routes: [{ kind: 'general', lines: [A, B] }], rules: [] };
    const ranking = rank({ a: full, b: used(50, 50) }, { candidates: [A, B], prefs });
    expect(order(ranking)).toEqual(['b', 'a']);
    expect(ranking.ranked[1].reason).toStartWith('behind, 70% or more used: ');
    expect(ranking.skipped).toEqual([]);
  });

  test('a nearly full 5-hour window that resets within 30 minutes does not push work away', () => {
    const ranking = rank({ a: used(95, 10, 20), b: used(30, 30) }, { candidates: [B, A] });
    expect(order(ranking)).toEqual(['a', 'b']);
    expect(ranking.ranked[0].reason).toBe(`5 hours 95% used (resets ${at(20)}), 7 days 10% used`);
  });

  test('a nearly full weekly window pushes work away even when the 5-hour one resets soon', () => {
    expect(order(rank({ a: used(5, 95, 20), b: used(30, 30) }, { candidates: [A, B] }))).toEqual([
      'b',
      'a',
    ]);
  });

  test('skips a line at 100 percent even when it resets soon', () => {
    expect(rank({ a: used(100, 10, 5) }, { candidates: [A] }).skipped).toEqual([
      { line: A, reason: 'usage exhausted' },
    ]);
  });

  test('unknown usage ranks below known room and above a crowded line', () => {
    const ranking = rank({ a: used(80, 10), c: used(40, 40) });
    expect(order(ranking)).toEqual(['c', 'b', 'a']);
    expect(ranking.ranked[1].reason).toBe('usage unknown');
  });

  test('counts a model-specific weekly window as the weekly figure', () => {
    const opus = used(5, null);
    opus.result.windows.push({ label: '7 days (Opus)', used: 3, limit: 100, resetAt: at(3000) });
    expect(rank({ a: opus }, { candidates: [A] }).ranked[0].reason).toBe(
      '5 hours 5% used, 7 days (Opus) 3% used'
    );
  });

  test('names a window it could not read as unknown', () => {
    expect(rank({ a: used(null, 17) }, { candidates: [A] }).ranked[0].reason).toBe(
      '5 hours unknown, 7 days 17% used'
    );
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
    expect(await invoke({ here: adapters(85), mini: adapters(20) }, lines)).toEqual({
      ranked: [
        { line: lines[1], reason: '5 hours 20% used, 7 days 10% used' },
        { line: lines[0], reason: 'behind, 70% or more used: 5 hours 85% used, 7 days 10% used' },
        {
          line: lines[2],
          reason: 'behind, 70% or more used: 5 hours 99% used, 7 days 99% used',
        },
      ],
      skipped: [],
      exhausted: false,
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
