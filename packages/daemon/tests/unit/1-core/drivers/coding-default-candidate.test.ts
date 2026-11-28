import { afterEach, describe, expect, test } from 'bun:test';
import type { ModelInfo } from '@hyperneo/shared';
import {
  createHyperneoAdapter,
  type HyperneoAdapterDeps,
} from '../../../../src/lib/drivers/hyperneo-adapter';
import { clearModelsCache, setModelsCache } from '../../../../src/lib/model-service';
import {
  codingCandidateLine,
  type CodingLines,
} from '../../../../src/lib/neo/packs/coding/stage-lines';
import { hyperneoSessionControl } from '../../../../src/lib/rpc-handlers/family-operations/drivers';

const model = (id: string, provider: string, releaseDate: string, available = true) =>
  ({ id, name: id, alias: id, provider, releaseDate, available }) as ModelInfo;

function candidateLines(defaultModel: string): CodingLines {
  const sessions = hyperneoSessionControl({
    deps: { db: { getGlobalSettings: () => ({}) }, config: { defaultModel } },
  } as never);
  const adapter = createHyperneoAdapter({ sessions } as unknown as HyperneoAdapterDeps);
  return {
    active: () => true,
    rank: async () => ({ order: [] }) as never,
    models: () => [],
    resolve: async (target) =>
      (await adapter.resolveStartConfiguration?.({
        place: { machine: '', name: '' },
        title: '',
        message: '',
        ...(target.model ? { model: target.model } : {}),
      })) ?? null,
  };
}

afterEach(() => clearModelsCache());

describe('codingCandidateLine', () => {
  test('resolves an omitted model to the configured default and its provider', async () => {
    setModelsCache(
      new Map([
        ['global', [model('glm-6', 'glm', '2026-01-01'), model('gpt-6', 'openai', '2026-09-01')]],
      ])
    );
    expect(
      (await codingCandidateLine(candidateLines('glm-6'), { adapter: 'hyperneo' })).line
    ).toMatchObject({ provider: 'glm', model: 'glm-6', harness: 'hyperneo' });
  });

  test('resolves an omitted model to the newest available one when the configured default is unavailable', async () => {
    setModelsCache(
      new Map([
        [
          'global',
          [
            model('glm-6', 'glm', '2026-01-01'),
            model('gpt-6', 'openai', '2026-09-01'),
            model('kimi-9', 'kimi', '2026-12-01', false),
          ],
        ],
      ])
    );
    expect(
      (await codingCandidateLine(candidateLines('retired-1'), { adapter: 'hyperneo' })).line
    ).toMatchObject({ provider: 'openai', model: 'gpt-6', harness: 'hyperneo' });
  });
});
