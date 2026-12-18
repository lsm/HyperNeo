import { describe, expect, test } from 'bun:test';
import {
  type Choice,
  chooseLines,
  proposalsFor,
  taskSize,
  type RouteLine,
} from '@hyperneo/shared/usage-routing';

const provider = 'codex';
const line = { provider, model: 'big', effort: 'medium', harness: 'hyperneo' };
const other = { provider: 'fixed', model: 'only', effort: 'high' };
const levels = { levels: ['low', 'medium', 'high'], defaultLevel: 'medium' };
const models = ['big', 'fast'].map((id) => ({ provider, id, codexReasoning: levels }));
const tiers = [
  { provider, model: 'big', tier: 'strong' as const },
  { provider, model: 'fast', tier: 'cheap' as const },
];
const kind = 'operate';
const input: Choice = {
  kind,
  estimate: { steps: 2 },
  models,
  tiers,
  candidates: [line],
  scope: {},
  prefs: { routes: [], rules: [] },
  holds: [],
  availability: {
    codex: 'ready',
    fixed: 'ready',
    'codex-desktop@': 'ready',
    'claude-desktop@': 'ready',
    'hyperneo@remote/codex': 'ready',
  },
  usage: {},
  now: 1,
  byRoom: true,
};
const factsFor = (options: Partial<Choice>): Choice => ({ ...input, ...options });
const prefs = (route: RouteLine) => ({ routes: [{ kind, lines: [route] }], rules: [] });
const sized = { ...line, model: 'fast', effort: 'low', routedAs: line };
const usage = (used: number) => ({
  readAt: 1,
  result: {
    supported: true as const,
    provider,
    windows: [{ label: '7 days', used, limit: 100, resetAt: null }],
  },
});

describe('taskSize', () => {
  test('uses medium for missing estimates and uncertain research', () => {
    expect(taskSize('design', undefined, { plan: true }).size).toBe('medium');
    expect(taskSize('investigate', { steps: 8 }, { producesFollowUp: true }).size).toBe('medium');
    expect(taskSize('research', { steps: 1 }, {}).size).toBe('medium');
  });

  test('large work takes precedence over a small estimate', () => {
    for (const change of [
      { kind: 'design' },
      { plan: true },
      { producesFollowUp: true },
      { estimate: { files: 4, lines: 1 } },
      { estimate: { files: 1, lines: 151 } },
      { estimate: { steps: 6 } },
    ]) {
      const task = { ...input, ...change };
      expect(taskSize(task.kind, task.estimate, task).size).toBe('large');
    }
  });
  test('counts production lines and steps at the boundaries', () => {
    expect(taskSize(kind, { files: 1, lines: 50, testLines: 900 }, {})).toEqual({
      size: 'small',
      rule: 'files<=1,lines<=50',
    });
    expect(taskSize(kind, { steps: 2 }, {}).size).toBe('small');
    for (const estimate of [
      { files: 1, lines: 51 },
      { files: 3, lines: 150 },
      { steps: 3 },
      { steps: 5 },
    ])
      expect(taskSize(kind, estimate, {}).size).toBe('medium');
    expect(taskSize('coding.review', undefined, {}).size).toBe('medium');
  });
});

describe('chooseLines', () => {
  test('automatic sizing honors provider allowlists, denials and supported effort bounds', () => {
    const fast = { provider, model: 'fast' };
    const rules = [
      { line: fast, allow: true, minEffort: 'medium' as const, maxEffort: 'medium' as const },
      { line: { provider, model: 'big' }, allow: false },
    ];
    const choose = (steps: number, catalog = models) =>
      chooseLines(
        factsFor({
          models: catalog,
          candidates: [line, { ...line, ...fast }, other],
          estimate: { steps },
          retainAlternatives: true,
          prefs: { rules, routes: [] },
        })
      );
    for (const steps of [1, 7]) {
      const result = choose(steps);
      expect(result.ranked[0].line).toMatchObject({ model: 'fast', effort: 'medium' });
      expect(result.ranked.some(({ line }) => line.model === 'big')).toBe(false);
      expect(result.ranked.some(({ line }) => line.provider === 'fixed')).toBe(true);
    }
    const limited = choose(1, [
      models[0],
      { ...models[1], codexReasoning: { ...levels, levels: ['low', 'high'] } },
    ]);
    expect(limited.ranked.map(({ line }) => line.provider)).toEqual(['fixed']);
  });

  test('a saved route cannot bypass the maximum or select an unlisted model', () => {
    const rules = [{ line: { provider, model: 'big' }, allow: true, maxEffort: 'low' as const }];
    const result = chooseLines(
      factsFor({
        candidates: [line, { ...line, model: 'fast' }],
        retainAlternatives: true,
        plan: true,
        prefs: { ...prefs({ ...line, effort: 'high' }), rules },
      })
    );
    expect(result.ranked[0].line).toMatchObject({ model: 'big', effort: 'low' });
    expect(result.ranked.some(({ line }) => line.model === 'fast')).toBe(false);
  });

  test('a harder report moves one size from the previous start, capped at large', () => {
    const standard = { ...models[0], id: 'middle', tier: 'standard' as const };
    for (const [harderFrom, size, model, effort] of [
      ['small', 'medium', 'middle', 'medium'],
      ['medium', 'large', 'big', 'high'],
      ['large', 'large', 'big', 'high'],
    ] as const) {
      const task = { ...input, harderFrom, models: [...models, standard] };
      const result = chooseLines(task);
      expect(result.size).toBe(size);
      expect(result.ranked[0].line).toMatchObject({ model, effort });
    }
  });

  test('fits provider settings to the task and prefers the next higher tier', () => {
    expect(chooseLines(input).ranked[0].line).toEqual(sized);
    expect(chooseLines(factsFor({ plan: true })).ranked[0].line).toMatchObject({
      model: 'big',
      effort: 'high',
    });
    expect(chooseLines(factsFor({ estimate: { steps: 3 } })).ranked[0].line).toMatchObject({
      model: 'big',
      effort: 'medium',
      routedAs: line,
    });
    const standard = { ...models[0], id: 'middle', tier: 'standard' as const };
    expect(
      chooseLines(factsFor({ estimate: { steps: 3 }, models: [...models, standard] })).ranked[0]
        .line.model
    ).toBe('middle');
  });

  test('the setting wins over a catalog tier, then catalog order decides', () => {
    const catalog: Choice['models'] = [
      { ...models[0], tier: 'cheap' },
      { ...models[1], tier: 'cheap' },
    ];
    expect(chooseLines(factsFor({ models: catalog, tiers: [] })).ranked[0].line.model).toBe('big');
    expect(chooseLines(factsFor({ models: catalog })).ranked[0].line.model).toBe('fast');
  });

  test('keeps the pair for fixed, untiered, remote or unsupported lines', () => {
    for (const options of [
      { models: [models[0]] },
      { tiers: [] },
      { models: [models[0], { provider, id: 'fast' }] },
    ])
      expect(chooseLines(factsFor(options)).ranked[0]).toEqual({
        line: { ...line, unsized: true },
        reason: 'usage unknown',
      });
    for (const candidate of [
      { ...line, daemon: 'remote' },
      { ...line, model: 'unknown', harness: 'claude-desktop' },
    ])
      expect(chooseLines(factsFor({ candidates: [candidate] })).ranked[0].line).toEqual({
        ...candidate,
        unsized: true,
      });
  });

  test('a Copilot model never borrows an Anthropic tier', () => {
    const copilot = 'anthropic-copilot';
    const candidate = { provider: copilot, model: 'opus' };
    const catalog = ['opus', 'sonnet'].map((id) => ({
      id,
      provider: copilot,
      codexReasoning: levels,
    }));
    const anthropic = catalog.map((m) => ({ ...m, provider: 'anthropic', tier: 'cheap' as const }));
    expect(
      chooseLines(
        factsFor({
          candidates: [candidate],
          models: [...anthropic, ...catalog],
          availability: { [copilot]: 'ready' },
        })
      ).ranked[0].line
    ).toEqual({ ...candidate, unsized: true });
  });

  test('sizing keeps quota order, including fixed providers', () => {
    const fixed = {
      provider: other.provider,
      id: other.model,
      tier: 'cheap' as const,
      codexReasoning: levels,
    };
    const result = chooseLines(
      factsFor({
        candidates: [line, other],
        models: [...models, fixed],
        usage: { codex: usage(80), fixed: usage(10) },
      })
    );
    expect(result.ranked.map((r) => r.line)).toEqual([{ ...other, unsized: true }, sized]);
  });

  test('routes on either the original or the chosen model place the line', () => {
    for (const model of ['big', 'fast']) {
      const result = chooseLines(
        factsFor({ candidates: [other, line], prefs: prefs({ provider, model }) })
      );
      expect(result.ranked[0].line).toEqual(sized);
    }
    expect(
      chooseLines(
        factsFor({
          prefs: prefs({ ...line, effort: undefined, stopAtPercent: 40 }),
          usage: { codex: usage(50) },
        })
      ).skipped[0].reason
    ).toContain('stopAtPercent');
  });

  test('a saved effort wins even if the candidate omits effort', () => {
    const high = { ...line, effort: 'high' };
    for (const candidate of [line, { provider, model: 'big', harness: line.harness }]) {
      expect(
        chooseLines(factsFor({ candidates: [candidate], prefs: prefs(high) })).ranked[0].line
      ).toEqual({
        ...candidate,
        effort: 'high',
        routedAs: candidate,
      });
    }
    const rules = [{ line: high, never: { kinds: [kind] } }];
    expect(
      chooseLines(factsFor({ prefs: { ...prefs(high), rules } })).skipped[0].line
    ).toMatchObject(high);
  });

  test('an unsupported route effort falls back to a fitted table effort', () => {
    const catalog: Choice['models'] = [
      models[0],
      { id: 'fast', provider, effortLevels: ['medium'] },
    ];
    const result = chooseLines(
      factsFor({
        models: catalog,
        prefs: prefs({ provider, model: 'fast', effort: 'high' }),
      })
    );
    expect(result.ranked[0].line).toEqual({ ...sized, effort: 'medium' });
  });

  test('automatic sizing keeps an eligible alternative when the cheap tier is held', () => {
    const result = chooseLines(
      factsFor({
        retainAlternatives: true,
        candidates: [line, { ...line, model: 'fast' }],
        holds: [{ provider, model: 'fast', waiting: true }],
      })
    );
    expect(result.ranked.map(({ line }) => line.model)).toEqual(['big']);
    expect(result.skipped[0].reason).toContain('held');
  });

  test('holds and rules judge catalog ids even when a tier names an alias', () => {
    const id = 'claude-sonnet-5-5';
    const target = { provider, model: id };
    const options = {
      models: [models[0], { ...models[1], id, alias: 'sonnet' }],
      tiers: [{ provider, model: 'sonnet', id, tier: 'cheap' as const }],
    };
    const result = chooseLines(factsFor({ ...options, holds: [{ ...target, waiting: true }] }));
    expect(result.skipped[0].line.model).toBe('sonnet');
    expect(result.skipped[0].reason).toContain('held');
    expect(
      chooseLines(
        factsFor({
          ...options,
          prefs: { routes: [], rules: [{ line: target, never: { kinds: [kind] } }] },
        })
      ).skipped[0].reason
    ).toBe('excluded by a rule');
  });

  test('unsized candidates only inherit a route position at the matching effort', () => {
    expect(
      chooseLines(
        factsFor({
          tiers: [],
          prefs: prefs({ ...line, effort: 'high' }),
          candidates: [other, line],
        })
      ).ranked[1].line
    ).toEqual({ ...line, unsized: true });
  });

  test('adapter checks accept the first valid pair or restore exact unsized matching', () => {
    const candidate = { ...line, harness: 'codex-desktop' };
    const facts = {
      ...input,
      models: [],
      candidates: [other, candidate],
      prefs: prefs({ ...candidate, effort: 'high' }),
    };
    const [route, table] = proposalsFor(facts)[1];
    const checked = (first: boolean, second: boolean) =>
      chooseLines({
        ...facts,
        checks: new Map([
          [route.check!, first],
          [table.check!, second],
        ]),
      }).ranked.map((r) => r.line);
    expect(checked(true, true)[0]).toMatchObject({ model: 'big', effort: 'high' });
    expect(checked(false, true)[0]).toMatchObject({ model: 'fast', effort: 'low' });
    expect(checked(false, false)[1]).toEqual({ ...candidate, unsized: true });
  });
});
