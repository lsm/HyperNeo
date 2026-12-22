import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Provider, ProviderUsageResult } from '@hyperneo/shared/provider';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createModelRoutingPack } from '../../../../src/lib/neo/packs/model-routing/pack.ts';
import { type RankInput, rankLines, USAGE_STALE_MS } from '@hyperneo/shared/usage-routing';
import { judgeMedium } from '../../helpers/model-judge.ts';

const NOW = Date.parse('2026-11-16T12:00:00Z');
const A = { provider: 'anthropic', model: 'opus', harness: 'hyperneo' };
const B = { provider: 'anthropic-codex', model: 'gpt', harness: 'hyperneo' };
const C = { provider: 'kimi', model: 'k2', harness: 'hyperneo' };
const usage = (used: number, readAt = NOW): RankInput['usage'][string] => ({
  result: {
    supported: true,
    provider: 'x',
    windows: [{ label: 'week', used, limit: 100, resetAt: null }],
  },
  readAt,
});
const input = (overrides: Partial<RankInput> = {}): RankInput => ({
  kind: 'coding.write',
  candidates: [A, B, C],
  scope: {},
  prefs: { routes: [], rules: [] },
  holds: [],
  usage: {},
  availability: { anthropic: 'ready', 'anthropic-codex': 'ready', kimi: 'ready' },
  now: NOW,
  ...overrides,
});

describe('rankLines', () => {
  test('keeps a configured line with no usage reader ranked, marked usage unknown', () => {
    const notSupported: ProviderUsageResult = {
      supported: false,
      provider: 'kimi',
      reason: 'not_supported',
    };
    expect(
      rankLines(input({ candidates: [C], usage: { kimi: { result: notSupported, readAt: NOW } } }))
    ).toMatchObject({
      ranked: [{ line: C, reason: 'usage unknown' }],
      skipped: [],
      exhausted: false,
    });
  });

  test.each<[string, Partial<RankInput>, string]>([
    [
      'a provider that is not configured',
      { availability: { 'anthropic-codex': 'ready', kimi: 'ready' } },
      'not configured',
    ],
    [
      'a provider that is not signed in',
      { availability: { anthropic: 'not signed in', 'anthropic-codex': 'ready', kimi: 'ready' } },
      'not signed in',
    ],
    [
      'a held line',
      { holds: [{ provider: 'anthropic', model: 'opus', reason: 'limit', retryAt: NOW + 60_000 }] },
      'held (limit) until 2026-11-16T12:01:00.000Z',
    ],
    ['an exhausted usage window', { usage: { anthropic: usage(100) } }, 'usage exhausted'],
    [
      'usage over the route’s stopAtPercent',
      {
        usage: { anthropic: usage(95) },
        prefs: {
          routes: [{ kind: 'coding.write', lines: [{ ...A, stopAtPercent: 90 }] }],
          rules: [],
        },
      },
      'over stopAtPercent 90',
    ],
    [
      'a line a rule excludes for this kind',
      { prefs: { routes: [], rules: [{ line: A, never: { kinds: ['coding.write'] } }] } },
      'excluded by a rule',
    ],
  ])('skips %s and says why', (_label, overrides, reason) => {
    const ranking = rankLines(input(overrides));
    expect(ranking.skipped).toEqual([{ line: A, reason }]);
    expect(ranking.ranked.map((entry) => entry.line)).toEqual([B, C]);
  });

  test('keeps a line at or under its stopAtPercent', () => {
    const routes = [{ kind: 'coding.write', lines: [{ ...A, stopAtPercent: 90 }] }];
    expect(
      rankLines(input({ usage: { anthropic: usage(90) }, prefs: { routes, rules: [] } })).ranked[0]
    ).toEqual({ line: A });
  });

  test('ranks a line whose hold has passed as usage unknown, and skips one still held', () => {
    const passed = rankLines(
      input({
        candidates: [A],
        holds: [{ provider: 'anthropic', model: 'opus', retryAt: NOW - 1 }],
      })
    );
    expect(passed.ranked).toEqual([{ line: A, reason: 'usage unknown' }]);
    const held = rankLines(
      input({
        candidates: [A],
        holds: [{ provider: 'anthropic', model: 'opus', retryAt: NOW + 1 }],
      })
    );
    expect(held.skipped.map((entry) => entry.line)).toEqual([A]);
  });

  test('treats a reading older than 15 minutes as usage unknown', () => {
    const stale = usage(100, NOW - USAGE_STALE_MS - 1);
    expect(rankLines(input({ candidates: [A], usage: { anthropic: stale } }))).toMatchObject({
      ranked: [{ line: A, reason: 'usage unknown' }],
      skipped: [],
      exhausted: false,
    });
  });

  test('a usage window whose reset has passed is not current evidence', () => {
    const reset = {
      result: {
        supported: true as const,
        provider: 'x',
        windows: [
          { label: 'week', used: 100, limit: 100, resetAt: new Date(NOW - 1).toISOString() },
        ],
      },
      readAt: NOW - 60_000,
    };
    expect(rankLines(input({ candidates: [A], usage: { anthropic: reset } })).ranked).toEqual([
      { line: A, reason: 'usage unknown' },
    ]);
  });

  test('a repository route or rule applies whatever the case of the repository name', () => {
    const scope = { repo: 'Owner/Repo' };
    const routes = [{ kind: 'coding.write', repos: ['owner/repo'], lines: [C] }];
    expect(rankLines(input({ scope, prefs: { routes, rules: [] } })).ranked[0].line).toEqual(C);
    const rules = [{ line: A, never: { repos: ['owner/REPO'] } }];
    expect(rankLines(input({ scope, prefs: { routes: [], rules } })).skipped).toEqual([
      { line: A, reason: 'excluded by a rule' },
    ]);
  });

  test('is exhausted only when every candidate is skipped', () => {
    const ranking = rankLines(input({ availability: {} }));
    expect(ranking.ranked).toEqual([]);
    expect(ranking.skipped.map((entry) => entry.reason)).toEqual([
      'not configured',
      'not configured',
      'not configured',
    ]);
    expect(ranking.exhausted).toBe(true);
    expect(rankLines(input({ availability: { kimi: 'ready' } })).exhausted).toBe(false);
  });

  test('lists route lines first in route order, the rest in caller order, and a repo route wins', () => {
    const routes = [
      { kind: 'coding.write', lines: [C] },
      { kind: 'coding.write', repos: ['org/app'], lines: [B] },
    ];
    const order = (scope: RankInput['scope']) =>
      rankLines(input({ scope, prefs: { routes, rules: [] } })).ranked.map((entry) => entry.line);
    expect(order({})).toEqual([C, A, B]);
    expect(order({ repo: 'org/app' })).toEqual([B, A, C]);
  });

  test('applies two only entries for one line as either-or', () => {
    const rules = [
      { line: A, only: { kinds: ['coding.review'] } },
      { line: A, only: { kinds: ['coding.write'], repos: ['org/tools'] } },
    ];
    const usable = (kind: string, repo: string) =>
      rankLines(input({ kind, candidates: [A], scope: { repo }, prefs: { routes: [], rules } }))
        .ranked.length === 1;
    expect(usable('coding.review', 'org/app')).toBe(true);
    expect(usable('coding.write', 'org/tools')).toBe(true);
    expect(usable('coding.write', 'org/app')).toBe(false);
  });
});

describe('createModelRoutingPack', () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    db.prepare(
      `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       VALUES ('model-routing', 'global', '', 'rules', ?, 'human', 1)`
    ).run(JSON.stringify([{ line: { provider: 'unused', model: 'unused' } }]));
    createTables(db);
  });
  afterEach(() => db.close());

  const provider = (signedIn: boolean, used: number | null): Provider =>
    ({
      isAvailable: async () => signedIn,
      getAuthStatus: async () => ({ isAuthenticated: signedIn }),
      ...(used === null
        ? {}
        : {
            getUsage: async () => ({
              supported: true,
              provider: 'x',
              windows: [{ label: 'week', used, limit: 100, resetAt: null }],
            }),
          }),
    }) as unknown as Provider;

  test('reads holds from held sessions, usage and sign-in from providers, and saved routes', async () => {
    db.prepare(
      `INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata, processing_state)
       VALUES ('held', 't', '/w', '2026-11-16', '2026-11-16', 'active', ?, '{}', ?)`
    ).run(
      JSON.stringify({ provider: 'anthropic', model: 'opus' }),
      JSON.stringify({
        status: 'rate_limit_cooldown',
        retryCount: 0,
        maxRetries: 0,
        retryAt: NOW + 60_000,
        reason: 'limit',
      })
    );
    db.prepare(
      `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       VALUES ('model-routing', 'global', '', 'routes', ?, 'human', 1)`
    ).run(JSON.stringify([{ kind: 'coding.write', lines: [C, B] }]));
    const providers: Record<string, Provider> = {
      anthropic: provider(true, 10),
      'anthropic-codex': provider(true, 100),
      kimi: provider(false, null),
    };
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: (id) => providers[id],
      now: () => NOW,
    });

    const gone = { provider: 'not-installed', model: 'x' };
    const ranking = await pack.rankLines!('coding.write', [A, B, C, gone], {});

    expect(ranking).toMatchObject({
      ranked: [],
      skipped: [
        { line: C, reason: 'not signed in' },
        { line: gone, reason: 'not configured' },
        { line: A, reason: 'held (limit) until 2026-11-16T12:01:00.000Z' },
        { line: B, reason: 'usage exhausted' },
      ],
      exhausted: true,
    });
    providers.kimi = provider(true, null);
    expect((await pack.rankLines!('coding.write', [A, B, C], {})).ranked).toEqual([
      { line: C, reason: 'usage unknown' },
    ]);
  });

  test('a provider whose usage or sign-in read hangs cannot block ranking', async () => {
    const never = () => new Promise<never>(() => {});
    const providers: Record<string, Provider> = {
      anthropic: { ...provider(true, null), getUsage: never } as unknown as Provider,
      'anthropic-codex': provider(true, 10),
      kimi: { ...provider(true, null), isAvailable: never } as unknown as Provider,
    };
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: (id) => providers[id],
      now: () => NOW,
      readDeadlineMs: 20,
    });
    expect(await pack.rankLines!('coding.write', [A, B, C], {})).toMatchObject({
      ranked: [
        {
          line: B,
          reason: 'leads, most room until reset: 5 hours unknown, week 10% used (reset unknown)',
        },
        { line: A, reason: 'usage unknown' },
      ],
      skipped: [{ line: C, reason: 'availability unknown' }],
      exhausted: false,
    });
  });

  test('usage is read in parallel and a fresh reading is not read again', async () => {
    let reads = 0;
    let open = 0;
    let most = 0;
    const counted = {
      ...provider(true, null),
      getUsage: async () => {
        reads += 1;
        open += 1;
        most = Math.max(most, open);
        await new Promise((resolve) => setTimeout(resolve, 5));
        open -= 1;
        return { supported: true, provider: 'x', windows: [] };
      },
    } as unknown as Provider;
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => counted,
      now: () => NOW,
    });
    await pack.rankLines!('coding.write', [A, B, C], {});
    await pack.rankLines!('coding.write', [A, B, C], {});
    expect({ reads, most }).toEqual({ reads: 3, most: 3 });
  });

  test('a usage read that finishes after the deadline is still kept, and is read once', async () => {
    let reads = 0;
    const slow = {
      ...provider(true, null),
      getUsage: async () => {
        reads += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return {
          supported: true,
          provider: 'x',
          windows: [{ label: 'week', used: 100, limit: 100, resetAt: null }],
        };
      },
    } as unknown as Provider;
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => slow,
      now: () => NOW,
      readDeadlineMs: 10,
    });
    const [first, overlapping] = await Promise.all([
      pack.rankLines!('coding.write', [A], {}),
      pack.rankLines!('coding.write', [A], {}),
    ]);
    expect([first.ranked, overlapping.ranked]).toEqual([
      [{ line: A, reason: 'usage unknown' }],
      [{ line: A, reason: 'usage unknown' }],
    ]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await pack.rankLines!('coding.write', [A], {})).toMatchObject({
      skipped: [{ line: A, reason: 'usage exhausted' }],
    });
    expect(reads).toBe(1);
  });

  test('a cached reading is read again once its window resets', async () => {
    let clock = NOW;
    const readings = [100, 0];
    const resetting = {
      ...provider(true, null),
      getUsage: async () => ({
        supported: true,
        provider: 'x',
        windows: [
          {
            label: 'week',
            used: readings.shift() ?? 0,
            limit: 100,
            resetAt: new Date(NOW + 60_000).toISOString(),
          },
        ],
      }),
    } as unknown as Provider;
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => resetting,
      now: () => clock,
    });
    expect(await pack.rankLines!('coding.write', [A], {})).toMatchObject({
      skipped: [{ line: A, reason: 'usage exhausted' }],
    });
    clock = NOW + 61_000;
    expect(await pack.rankLines!('coding.write', [A], {})).toMatchObject({
      ranked: [{ line: A }],
      skipped: [],
    });
    expect(readings).toEqual([]);
  });

  test('a usage read that never settles is given up, and a late old read cannot overwrite a newer one', async () => {
    let clock = NOW;
    let settleFirst: (value: ProviderUsageResult) => void = () => {};
    const window = (used: number) => ({
      supported: true as const,
      provider: 'x',
      windows: [{ label: 'week', used, limit: 100, resetAt: null }],
    });
    const calls = [
      () => new Promise<ProviderUsageResult>((resolve) => (settleFirst = resolve)),
      async () => window(100),
    ];
    const hung = {
      ...provider(true, null),
      getUsage: () => (calls.shift() ?? (async () => window(100)))(),
    } as unknown as Provider;
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => hung,
      now: () => clock,
      readDeadlineMs: 10,
    });
    expect((await pack.rankLines!('coding.write', [A], {})).ranked).toEqual([
      { line: A, reason: 'usage unknown' },
    ]);
    clock = NOW + USAGE_STALE_MS + 1;
    expect(await pack.rankLines!('coding.write', [A], {})).toMatchObject({
      skipped: [{ line: A, reason: 'usage exhausted' }],
    });
    settleFirst(window(0));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await pack.rankLines!('coding.write', [A], {})).toMatchObject({
      skipped: [{ line: A, reason: 'usage exhausted' }],
    });
    expect(calls).toEqual([]);
  });

  test('a manual-retry or sign-in hold keeps its line skipped after retryAt passes, while usage is unknown', async () => {
    const seed = (id: string, model: string, state: Record<string, unknown>) =>
      db
        .prepare(
          `INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata, processing_state)
           VALUES (?, 't', '/w', '2026-11-16', '2026-11-16', 'active', ?, '{}', ?)`
        )
        .run(
          id,
          JSON.stringify({ provider: 'anthropic', model }),
          JSON.stringify({ status: 'rate_limit_cooldown', retryCount: 0, maxRetries: 0, ...state })
        );
    seed('manual', 'opus', { retryAt: NOW - 60_000, reason: 'limit', manualRetry: true });
    seed('login', 'sonnet', { retryAt: NOW - 60_000, reason: 'login' });
    seed('timed', 'haiku', { retryAt: NOW - 60_000, reason: 'limit' });
    const lines = ['opus', 'sonnet', 'haiku'].map((model) => ({ ...A, model }));
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => provider(true, null),
      now: () => NOW,
    });
    expect(await pack.rankLines!('coding.write', lines, {})).toMatchObject({
      ranked: [{ line: lines[2], reason: 'usage unknown' }],
      skipped: [
        { line: lines[0], reason: 'held (limit) until the session is retried' },
        { line: lines[1], reason: 'held (login) until the session is retried' },
      ],
      exhausted: false,
    });
  });

  test('a provider replaced under the same id, or signed in to another account, is read again', async () => {
    const reading = (used: number, email: string) =>
      ({
        isAvailable: async () => true,
        getAuthStatus: async () => ({ isAuthenticated: true, user: { email } }),
        getUsage: async () => ({
          supported: true,
          provider: 'x',
          windows: [{ label: 'week', used, limit: 100, resetAt: null }],
        }),
      }) as unknown as Provider;
    let current = reading(100, 'first@example.com');
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => current,
      now: () => NOW,
    });
    expect((await pack.rankLines!('coding.write', [A], {})).skipped).toEqual([
      { line: A, reason: 'usage exhausted' },
    ]);
    current = reading(0, 'first@example.com');
    expect((await pack.rankLines!('coding.write', [A], {})).ranked).toEqual([
      { line: A, reason: '5 hours unknown, week 0% used (reset unknown)' },
    ]);
    const account = current as unknown as { getAuthStatus: () => Promise<unknown> };
    const exhausted = reading(100, 'second@example.com') as unknown as {
      getUsage: () => Promise<unknown>;
    };
    account.getAuthStatus = async () => ({
      isAuthenticated: true,
      user: { email: 'second@example.com' },
    });
    (current as unknown as { getUsage: () => Promise<unknown> }).getUsage = exhausted.getUsage;
    expect((await pack.rankLines!('coding.write', [A], {})).skipped).toEqual([
      { line: A, reason: 'usage exhausted' },
    ]);
  });

  test('changing whether extra credits count reads the usage again', async () => {
    let extra = false;
    const owner = {
      isAvailable: async () => true,
      getAuthStatus: async () => ({ isAuthenticated: true }),
      usesExtraCredits: () => extra,
      getUsage: async () => ({
        supported: true,
        provider: 'x',
        windows: [{ label: 'Monthly', used: 30, limit: extra ? 55 : 30, resetAt: null }],
      }),
    } as unknown as Provider;
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => owner,
      now: () => NOW,
    });
    expect((await pack.rankLines!('coding.write', [A], {})).skipped).toEqual([
      { line: A, reason: 'usage exhausted' },
    ]);
    extra = true;
    expect((await pack.rankLines!('coding.write', [A], {})).skipped).toEqual([]);
    extra = false;
    expect((await pack.rankLines!('coding.write', [A], {})).skipped).toEqual([
      { line: A, reason: 'usage exhausted' },
    ]);
  });

  test('a late usage read for a replaced provider cannot repopulate the cache', async () => {
    let settleOld: (value: ProviderUsageResult) => void = () => {};
    const slow = {
      isAvailable: async () => true,
      getAuthStatus: async () => ({ isAuthenticated: true }),
      getUsage: () => new Promise<ProviderUsageResult>((resolve) => (settleOld = resolve)),
    } as unknown as Provider;
    const fresh = provider(true, 0);
    let current = slow;
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => current,
      now: () => NOW,
      readDeadlineMs: 10,
    });
    await pack.rankLines!('coding.write', [A], {});
    current = fresh;
    expect((await pack.rankLines!('coding.write', [A], {})).ranked).toEqual([
      { line: A, reason: '5 hours unknown, week 0% used (reset unknown)' },
    ]);
    settleOld({
      supported: true,
      provider: 'x',
      windows: [{ label: 'week', used: 100, limit: 100, resetAt: null }],
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await pack.rankLines!('coding.write', [A], {})).ranked).toEqual([
      { line: A, reason: '5 hours unknown, week 0% used (reset unknown)' },
    ]);
  });

  test('ignores holds left on archived and ended sessions', async () => {
    const cooling = JSON.stringify({
      status: 'rate_limit_cooldown',
      retryCount: 0,
      maxRetries: 0,
      retryAt: NOW + 60_000,
      reason: 'limit',
    });
    const insert = db.prepare(
      `INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata, processing_state, archived_at)
       VALUES (?, 't', '/w', '2026-11-16', '2026-11-16', ?, ?, '{}', ?, ?)`
    );
    const config = JSON.stringify({ provider: 'anthropic', model: 'opus' });
    insert.run('archived', 'archived', config, cooling, '2026-11-16');
    insert.run('ended', 'ended', config, cooling, null);
    const pack = createModelRoutingPack({
      judge: judgeMedium,
      database: () => db,
      provider: () => provider(true, 10),
      now: () => NOW,
    });

    expect(await pack.rankLines!('coding.write', [A], {})).toMatchObject({
      ranked: [{ line: A, reason: '5 hours unknown, week 10% used (reset unknown)' }],
      skipped: [],
      exhausted: false,
    });
  });
});
