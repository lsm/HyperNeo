import { describe, expect, test, vi } from 'vitest';
import type { ModelInfo } from '@hyperneo/shared';
import type { Provider } from '@hyperneo/shared/provider';
import type { WorkAdapter } from '../../../../src/lib/drivers/types';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations';

const entered = vi.hoisted(() => [] as string[]);

vi.mock('superpipe', async (importOriginal) => {
  const { recordPipelineEntries } = await import('../../../helpers/pipeline-entries');
  return recordPipelineEntries(await importOriginal<typeof import('superpipe')>(), entered);
});

describe('work.adapters', () => {
  test('returns the adapter catalog through its named pipeline', async () => {
    const operation = createWorkVerbOperations({
      adapters: () => [],
      daemonName: 'local',
      remote: { list: () => [], invoke: async () => ({}) },
    }).find((entry) => entry.name === 'work.adapters');
    expect(operation).toBeDefined();
    entered.length = 0;
    expect(await operation?.execute({}, { source: 'rpc' })).toEqual({ ok: true, value: [] });
    expect(entered).toEqual(['work.adapters']);
  });

  test('lists a provider balance beside its windows', async () => {
    const balances = [{ label: 'Balance', amount: 12.5, currency: 'USD' }];
    const usage: Record<string, object> = {
      prepaid: { supported: true, provider: 'prepaid', windows: [], balances },
      planned: { supported: true, provider: 'planned', windows: [] },
    };
    const operation = createWorkVerbOperations({
      adapters: () => [
        {
          id: 'hyperneo',
          capabilities: ['start'],
          identity: { configurable: true },
        } as unknown as WorkAdapter,
      ],
      availableModels: async () =>
        Object.keys(usage).map((provider) => ({ id: provider, provider }) as ModelInfo),
      provider: (id) =>
        ({ id, isAvailable: () => true, getUsage: async () => usage[id] }) as unknown as Provider,
      daemonName: 'local',
      remote: { list: () => [], invoke: async () => ({}) },
    }).find((entry) => entry.name === 'work.adapters');

    const result = await operation?.execute(
      { startFor: 'hyperneo', usage: true },
      { source: 'rpc' }
    );

    expect(operation?.resultSchema.parse(result)).toMatchObject({
      value: [
        {
          providers: [
            { provider: 'prepaid', availability: 'ready', windows: [], balances },
            { provider: 'planned', availability: 'ready', windows: [] },
          ],
        },
      ],
    });
    expect(JSON.stringify(result).match(/balances/g)).toHaveLength(1);
  });
});
