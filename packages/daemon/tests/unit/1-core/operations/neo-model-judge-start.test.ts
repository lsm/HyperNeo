import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ModelInfo } from '@hyperneo/shared';
import type { Provider } from '@hyperneo/shared/provider';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createModelRoutingPack } from '../../../../src/lib/neo/packs/model-routing/pack.ts';
import type { JudgeInput } from '../../../../src/lib/neo/packs/model-routing/judge.ts';

const model = (id: string, provider = 'anthropic') =>
  ({ id, provider, name: id, effortLevels: ['low', 'medium', 'high'] }) as ModelInfo;
const provider = { isAvailable: async () => true } as unknown as Provider;
const target = { verb: 'start' as const, adapter: 'hyperneo' };
const draft = {
  title: 'Release the desktop app',
  instruction: 'Run the three release steps.',
  named: { workKind: 'operate' },
  producesFollowUp: true,
};

describe('rankStart with the model judge', () => {
  let db: Database;
  let seen: JudgeInput[];

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    seen = [];
  });
  afterEach(() => db.close());

  const pack = (judge: (input: JudgeInput) => Promise<unknown>) =>
    createModelRoutingPack({
      database: () => db,
      provider: () => provider,
      models: () => [model('opus'), model('sonnet')],
      judge: async (input) => {
        seen.push(input);
        return (await judge(input)) as Awaited<ReturnType<typeof createJudge>>;
      },
    });
  const createJudge = async (line: number) => ({
    line,
    reason: 'A routine release needs the cheaper line.',
    usage: { input: 1200, output: 40 },
  });

  test('offers every effort pair, starts on the pick and records its reason and tokens', async () => {
    const routing = pack(() => createJudge(5));
    const selected = await routing.rankStart!({ draft, target, scope: {} });
    expect(seen[0]?.ranking.ranked.map(({ line }) => `${line.model}:${line.effort}`)).toEqual([
      'opus:low',
      'opus:medium',
      'opus:high',
      'sonnet:low',
      'sonnet:medium',
      'sonnet:high',
    ]);
    expect(seen[0]?.task).toMatchObject({
      kind: 'operate',
      title: draft.title,
      producesFollowUp: true,
    });
    expect(selected).toMatchObject({ provider: 'anthropic', model: 'sonnet', effort: 'medium' });
    if ('reason' in selected) throw new Error(selected.reason);
    const record = routing.routingFor!({
      rankingId: selected.rankingId,
      draft,
      target: { ...target, provider: 'anthropic', model: 'sonnet', effort: 'medium' },
    });
    expect(record).toMatchObject({
      automatic: true,
      judgeTokens: { input: 1200, output: 40 },
      rankedFirst: { reason: 'A routine release needs the cheaper line.' },
    });
  });

  test('adds the previous judge tokens and passes the harder report on a harder restart', async () => {
    const routing = pack(() => createJudge(3));
    const harder = {
      ...draft,
      named: {
        workKind: 'operate',
        routing: {
          automatic: true,
          harder: { report: 'More dependencies found' },
          line: { provider: 'anthropic', model: 'sonnet', effort: 'low' },
          judgeTokens: { input: 100, output: 10 },
        },
      },
    };
    const selected = await routing.rankStart!({ draft: harder, target, scope: {} });
    if ('reason' in selected) throw new Error(selected.reason);
    expect(seen[0]?.task.harder).toEqual({
      line: { provider: 'anthropic', model: 'sonnet', effort: 'low' },
      report: 'More dependencies found',
    });
    expect(
      routing.routingFor!({
        rankingId: selected.rankingId,
        draft: harder,
        target: { ...target, ...selected },
      })
    ).toMatchObject({ judgeTokens: { input: 1300, output: 50 } });
  });

  test('refuses the start with the judge failure and never picks a line itself', async () => {
    const routing = pack(async () => {
      throw new Error('model_judge_failed: anthropic/judge (setting): timeout');
    });
    expect(await routing.rankStart!({ draft, target, scope: {} })).toEqual({
      reason: 'model_judge_failed: anthropic/judge (setting): timeout',
    });
  });

  test('a judge out of usage names the instant to ask it again', async () => {
    const NOW = Date.parse('2026-12-24T17:00:00Z');
    const reason =
      "model_judge_failed: anthropic/judge (setting): The model answered with an error: rate_limit: You've hit your 5-hour limit · resets 12:10pm (America/New_York)";
    const routing = createModelRoutingPack({
      database: () => db,
      provider: () => provider,
      models: () => [model('opus')],
      judge: async () => {
        throw new Error(reason);
      },
      now: () => NOW,
    });
    expect(await routing.rankStart!({ draft, target, scope: {} })).toEqual({
      reason,
      retryAt: Date.parse('2026-12-24T17:11:00Z'),
    });
  });

  test('an only rule keeps every effort pair of its model out of the judge list', async () => {
    db.prepare(
      `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       VALUES ('model-routing', 'global', '', 'rules', ?, 'human', 1)`
    ).run(
      JSON.stringify([
        { line: { provider: 'anthropic', model: 'opus' }, only: { kinds: ['coding.verify'] } },
      ])
    );
    await pack(() => createJudge(1)).rankStart!({ draft, target, scope: {} });
    expect(seen[0]?.ranking.ranked.map(({ line }) => line.model)).toEqual([
      'sonnet',
      'sonnet',
      'sonnet',
    ]);
  });

  const saveEffort = (value: unknown) =>
    db
      .prepare(
        `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
         VALUES ('model-routing', 'global', '', 'effort', ?, 'human', 1)`
      )
      .run(JSON.stringify(value));

  test('hands the judge the built-in effort preference when none is saved', async () => {
    await pack(() => createJudge(1)).rankStart!({ draft, target, scope: {} });
    expect(seen[0]?.effort).toEqual({ default: 'medium', raise: true, never: [] });
  });

  test('a saved effort preference reaches the judge and its never levels leave the candidates', async () => {
    const effort: JudgeInput['effort'] = { default: 'low', raise: false, never: ['high'] };
    saveEffort(effort);
    await pack(() => createJudge(1)).rankStart!({ draft, target, scope: {} });
    expect(seen[0]?.effort).toEqual(effort);
    expect(seen[0]?.ranking.ranked.map(({ line }) => `${line.model}:${line.effort}`)).toEqual([
      'opus:low',
      'opus:medium',
      'sonnet:low',
      'sonnet:medium',
    ]);
  });

  test('a named model starts at the saved default effort and an explicit effort still wins', async () => {
    saveEffort({ default: 'high', raise: true, never: ['low'] });
    const routing = pack(() => createJudge(1));
    expect(
      await routing.rankStart!({ draft, target: { ...target, model: 'opus' }, scope: {} })
    ).toMatchObject({ model: 'opus', effort: 'high' });
    expect(
      await routing.rankStart!({
        draft,
        target: { ...target, model: 'opus', effort: 'low' },
        scope: {},
      })
    ).toMatchObject({ model: 'opus', effort: 'low' });
    expect(seen).toEqual([]);
  });

  test('records providerNamed only when the caller named the provider', async () => {
    const routing = pack(() => createJudge(1));
    const recordFor = async (providerNamed: boolean) => {
      const selected = await routing.rankStart!({
        draft,
        target: { ...target, provider: 'anthropic' },
        providerNamed,
        scope: {},
      });
      if ('reason' in selected) throw new Error(selected.reason);
      return routing.routingFor!({
        rankingId: selected.rankingId,
        draft,
        target: { ...target, ...selected },
      });
    };
    expect(await recordFor(true)).toMatchObject({ providerPinned: true, providerNamed: true });
    expect(await recordFor(false)).not.toHaveProperty('providerNamed');
  });

  test('a named model keeps the pinned path and never calls the judge', async () => {
    const selected = await pack(() => createJudge(1)).rankStart!({
      draft,
      target: { ...target, model: 'opus' },
      scope: {},
    });
    expect(selected).toMatchObject({ model: 'opus', effort: 'medium' });
    expect(seen).toEqual([]);
  });

  test('a manual ranking applies a rule saved on a model alias to its catalog id', async () => {
    db.prepare(
      `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       VALUES ('model-routing', 'global', '', 'rules', ?, 'human', 1)`
    ).run(
      JSON.stringify([
        { line: { provider: 'anthropic', model: 'sonnet' }, never: { kinds: ['operate'] } },
      ])
    );
    const routing = createModelRoutingPack({
      database: () => db,
      provider: () => provider,
      models: () => [{ ...model('claude-sonnet-5-5'), alias: 'sonnet' }],
      judge: async () => createJudge(1),
    });
    const rank = routing.operations!.find((entry) => entry.name === 'neo.model.rank')!;
    const line = { harness: 'hyperneo', provider: 'anthropic', model: 'claude-sonnet-5-5' };
    const result = (await rank.execute({ kind: 'operate', lines: [line] }, {} as never)) as {
      ranked: unknown[];
      skipped: { line: unknown; reason: string }[];
    };
    expect(result.ranked).toEqual([]);
    expect(result.skipped).toEqual([{ line, reason: 'excluded by a rule' }]);
    expect(seen).toEqual([]);
  });

  test('a provider the human names is used even when it runs out before its reset, with a warning naming where other work goes', async () => {
    const NOW = Date.parse('2026-12-20T12:00:00Z');
    const withUsage = (used: number, days: number) =>
      ({
        isAvailable: async () => true,
        getAuthStatus: async () => ({ isAuthenticated: true }),
        getUsage: async () => ({
          supported: true,
          provider: 'x',
          windows: [
            {
              label: '7 days',
              used,
              limit: 100,
              resetAt: new Date(NOW + days * 86_400_000).toISOString(),
            },
          ],
        }),
      }) as unknown as Provider;
    const providers: Record<string, Provider> = {
      anthropic: withUsage(57, 6),
      'anthropic-codex': withUsage(10, 6),
    };
    db.prepare(
      `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       VALUES ('model-routing', 'global', '', 'routes', ?, 'human', 1)`
    ).run(
      JSON.stringify([
        {
          kind: 'operate',
          lines: [
            { provider: 'anthropic', model: 'opus', effort: 'medium' },
            { provider: 'anthropic-codex', model: 'gpt', effort: 'medium' },
          ],
        },
      ])
    );
    const routing = createModelRoutingPack({
      database: () => db,
      provider: (id) => providers[id],
      models: () => [
        { ...model('opus'), alias: 'opus' },
        { ...model('gpt', 'anthropic-codex'), alias: 'gpt' },
      ],
      judge: async () => createJudge(1),
      now: () => NOW,
    });
    const selected = await routing.rankStart!({
      draft,
      target: { ...target, provider: 'anthropic' },
      providerNamed: true,
      scope: {},
    });
    expect(selected).toMatchObject({ provider: 'anthropic' });
    const warning = 'warning' in selected ? selected.warning : undefined;
    expect(warning).toContain('anthropic usage is low');
    expect(warning).toContain('Other work is going to anthropic-codex');
    providers.anthropic = withUsage(100, 6);
    const spent = await routing.rankStart!({
      draft,
      target: { ...target, provider: 'anthropic' },
      providerNamed: true,
      scope: {},
    });
    expect(spent).toMatchObject({ provider: 'anthropic' });
    expect('warning' in spent ? spent.warning : '').toContain('a window is used up');
    const adapterDefault = await routing.rankStart!({
      draft,
      target: { ...target, provider: 'anthropic' },
      scope: {},
    });
    expect(adapterDefault).toMatchObject({ reason: expect.stringContaining('usage exhausted') });
    const quiet = await routing.rankStart!({
      draft,
      target: { ...target, provider: 'anthropic-codex' },
      providerNamed: true,
      scope: {},
    });
    expect('warning' in quiet).toBe(false);
  });
});
