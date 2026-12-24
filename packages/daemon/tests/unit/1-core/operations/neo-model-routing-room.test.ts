import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Provider } from '@hyperneo/shared/provider';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createModelRoutingPack } from '../../../../src/lib/neo/packs/model-routing/pack.ts';
import { judgeMedium } from '../../helpers/model-judge.ts';

const NOW = Date.parse('2026-11-16T12:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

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

describe('neo.model.rank', () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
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
      judge: judgeMedium,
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
      rankingId: expect.any(String),
      usage: expect.any(Array),
    });
  });

  test('remote HyperNeo checks each provider before ranking its quota against the local login', async () => {
    const lines = [
      claude,
      ...['spent', 'signed-out', 'roomy'].map((provider) => ({
        ...claude,
        provider,
        daemon: 'peer',
        harness: 'hyperneo',
      })),
    ];
    const peer = {
      ok: true,
      value: [
        {
          id: 'hyperneo',
          capabilities: ['start'],
          providers: [
            { provider: 'spent', availability: 'ready', windows: used(10, 100).result.windows },
            { provider: 'signed-out', availability: 'not signed in' },
            {
              provider: 'roomy',
              availability: 'ready',
              windows: used(21, 37, 180, 1.3).result.windows,
            },
          ],
        },
      ],
    };
    expect(await invoke({ peer }, lines)).toMatchObject({
      ranked: [{ line: lines[3], reason: expect.stringContaining('1.3 days') }, { line: lines[0] }],
      skipped: expect.arrayContaining([
        { line: lines[1], reason: 'usage exhausted' },
        { line: lines[2], reason: 'not signed in' },
      ]),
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
