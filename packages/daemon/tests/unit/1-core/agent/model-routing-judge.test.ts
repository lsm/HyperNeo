import { describe, expect, it } from 'vitest';
import {
  judgeModel,
  judgePrompt,
  readJudgePick,
  selectJudgeModel,
  type JudgeInput,
} from '../../../../src/lib/neo/packs/model-routing/judge';
import type { ModelInfo } from '@hyperneo/shared';

const candidate = { provider: 'anthropic', model: 'a', effort: 'low' };
const input: JudgeInput = {
  task: { kind: 'operate', title: 'Task', instruction: 'x'.repeat(4100) },
  ranking: { ranked: [{ line: candidate, reason: 'room' }], skipped: [], exhausted: false },
  routes: [{ kind: 'operate', lines: [candidate] }],
  scope: {},
  catalog: [],
  tiers: [],
  effort: { default: 'medium', raise: true, never: [] },
};
const model = { provider: 'anthropic', model: 'judge', source: 'setting' } as const;

describe('judgePrompt', () => {
  it('matches saved model aliases to catalog IDs while preserving effort', () => {
    const catalog = [
      { provider: 'anthropic', id: 'a', alias: 'sonnet', name: 'Sonnet' },
    ] as ModelInfo[];
    const routes = [
      {
        kind: 'operate',
        lines: [
          { provider: 'anthropic', model: 'sonnet', effort: 'high' },
          { provider: 'anthropic', model: 'sonnet', effort: 'low' },
        ],
      },
    ];
    const result = JSON.parse(judgePrompt({ ...input, catalog, routes }));
    expect(result.candidates[0].routePosition).toBe(2);
  });
  it('resolves tier overrides through the matching provider catalog', () => {
    const catalog = [
      { provider: 'anthropic', id: 'a', alias: 'sonnet', name: 'Sonnet', tier: 'standard' },
    ] as ModelInfo[];
    const tiers = [{ provider: 'anthropic', model: 'sonnet', tier: 'strong' as const }];
    const result = JSON.parse(judgePrompt({ ...input, catalog, tiers }));
    expect(result.candidates[0].tier).toBe('strong');
  });
  it('omits internal ranking fields from candidates', () => {
    const line = { ...candidate, daemon: 'local', routedAs: candidate, unsized: true };
    const result = JSON.parse(
      judgePrompt({ ...input, ranking: { ...input.ranking, ranked: [{ line, reason: 'room' }] } })
    );
    expect(result.candidates).toEqual([
      {
        number: 1,
        provider: 'anthropic',
        model: 'a',
        effort: 'low',
        harness: 'hyperneo',
        machine: 'local',
        routePosition: 1,
        reason: 'room',
      },
    ]);
  });
  it('hands the judge the usage table so it can pick provider, then model, then effort', () => {
    const row = {
      login: 'anthropic',
      known: true,
      windows: [],
      runsOutBeforeReset: true,
      projectedPercentAtReset: 399,
    };
    const result = JSON.parse(
      judgePrompt({ ...input, ranking: { ...input.ranking, usage: [row] } })
    );
    expect(result.usage).toEqual([row]);
    expect(JSON.parse(judgePrompt(input)).usage).toEqual([]);
  });
  it('hands the judge the saved effort preference as guidance', () => {
    const effort = { default: 'low' as const, raise: false, never: ['max' as const] };
    expect(JSON.parse(judgePrompt({ ...input, effort })).effortPreference).toEqual(effort);
  });
  it('includes only eligible numbered lines and limits instructions', () => {
    const result = JSON.parse(judgePrompt(input));
    expect(result.task.instruction).toHaveLength(4000);
    expect(result.candidates).toMatchObject([
      { number: 1, model: 'a', routePosition: 1, reason: 'room' },
    ]);
  });
});
describe('readJudgePick', () => {
  it('accepts a listed line and rejects invalid replies', () => {
    expect(readJudgePick('{"line":1,"reason":"Fits."}', 1)).toEqual({ line: 1, reason: 'Fits.' });
    expect(readJudgePick('```json\n{"line":1,"reason":"Fits."}\n```', 1)).toEqual({
      line: 1,
      reason: 'Fits.',
    });
    expect(readJudgePick('Selection: {"line":1,"reason":"Fits."}', 1)).toEqual({
      line: 1,
      reason: 'Fits.',
    });
    for (const text of [
      'no',
      '```json\n{"line":2,"reason":"No"}\n```',
      '{"line":2,"reason":"No"}',
      '{"line":0,"reason":"No"}',
      '{"line":1,"reason":""}',
    ])
      expect(() => readJudgePick(text, 1)).toThrow();
  });
});
describe('selectJudgeModel', () => {
  it('uses the setting, then the newest usable Terra, then the current model', () => {
    const current = { provider: 'anthropic-codex', model: 'current' };
    const catalog = [
      { id: 'gpt-5.6-terra', provider: current.provider, available: true },
      { id: 'gpt-6.1-terra', provider: current.provider, available: true },
    ] as ModelInfo[];
    expect(
      selectJudgeModel({ judgeModel: { provider: 'x', model: 'y' } }, current, catalog).model
    ).toBe('y');
    expect(selectJudgeModel({}, current, catalog).model).toBe('gpt-6.1-terra');
    expect(selectJudgeModel({}, current, []).model).toBe('current');
  });
});
describe('judgeModel', () => {
  it('returns the chosen line and the SDK usage', async () => {
    let selected: string | undefined;
    const query = async function* (request: { options: { model?: string } }) {
      selected = request.options.model;
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: '{"line":1,"reason":"Fits."}' }],
          usage: {
            input_tokens: 12,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 5,
            output_tokens: 3,
          },
        },
      };
    } as unknown as NonNullable<Parameters<typeof judgeModel>[3]>;
    expect(await judgeModel(input, model, { ANTHROPIC_MODEL: 'ambient' }, query)).toEqual({
      line: 1,
      reason: 'Fits.',
      usage: { input: 37, output: 3 },
    });
    expect(selected).toBe('judge');
  });
  it('reports model errors without selecting a fallback', async () => {
    const query = async function* () {
      yield { type: 'assistant', error: 'model_not_found', message: { content: [] } };
    } as unknown as NonNullable<Parameters<typeof judgeModel>[3]>;
    await expect(judgeModel(input, model, {}, query)).rejects.toThrow(
      'model_judge_failed: anthropic/judge (setting)'
    );
  });
  it('rejects a reply naming a line outside the list', async () => {
    const query = async function* () {
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: '{"line":2,"reason":"Fits."}' }],
          usage: { input_tokens: 12, output_tokens: 3 },
        },
      };
    } as unknown as NonNullable<Parameters<typeof judgeModel>[3]>;
    await expect(judgeModel(input, model, {}, query)).rejects.toThrow('invalid judge reply');
  });
});
