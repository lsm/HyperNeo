import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { resetProviderRegistry, getProviderRegistry } from '../../../../src/lib/providers/registry';
import { resetProviderFactory } from '../../../../src/lib/providers/factory';
import {
  parseProviderConfig,
  removeProviderFromRegistry,
  syncProviderToRegistry,
} from '../../../../src/lib/providers/provider-sync';
import {
  getProviderCatalogEpoch,
  getProviderCatalogModels,
} from '../../../../src/lib/model-service';
import type { ModelInfo, ProviderRecord } from '@hyperneo/shared';
import type { Provider, ProviderCredentials } from '@hyperneo/shared/provider';

function createMockProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'test-provider',
    displayName: 'Test Provider',
    isAvailable: mock(async () => true),
    getAuthStatus: mock(async () => ({ isAuthenticated: true })),
    logout: mock(async () => {}),
    shutdown: mock(async () => {}),
    ...overrides,
  } as Provider;
}

describe('provider config sync', () => {
  beforeEach(() => {
    resetProviderFactory();
    resetProviderRegistry();
  });

  afterEach(() => {
    resetProviderFactory();
    resetProviderRegistry();
  });

  it('parses valid model configuration', () => {
    expect(
      parseProviderConfig(
        JSON.stringify({
          models: [
            { id: 'model-a', name: 'Model A' },
            { id: 'model-b', name: 42 },
            null,
            { name: 'missing id' },
          ],
        })
      )
    ).toEqual({
      models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b' }],
    });
  });

  it('keeps an explicitly empty models list distinct from absent models', () => {
    expect(parseProviderConfig(JSON.stringify({ models: [] }))).toEqual({
      models: [],
    });
    expect(parseProviderConfig(JSON.stringify({}))).toEqual({});
    expect(parseProviderConfig(JSON.stringify({ models: null }))).toEqual({});
    expect(parseProviderConfig(undefined)).toEqual({});
  });

  it('treats a nonempty models array with no valid entries as absent', () => {
    expect(parseProviderConfig(JSON.stringify({ models: [null] }))).toEqual({});
    expect(parseProviderConfig(JSON.stringify({ models: [{ name: 'missing id' }] }))).toEqual({});
  });

  it('falls back to empty configuration for malformed JSON', () => {
    expect(parseProviderConfig('{invalid')).toEqual({});
  });

  it('stores curation for providers without a provider-specific setter', async () => {
    const provider = createMockProvider({ id: 'deepseek' });
    getProviderRegistry().register(provider);
    const record = {
      id: 'deepseek-record',
      providerId: 'deepseek',
      displayName: 'DeepSeek',
      kind: 'built_in',
      authType: 'api_key',
      isEnabled: true,
      isDefault: false,
      sortOrder: 0,
      configJson: JSON.stringify({ models: [{ id: 'deepseek-v4-pro' }] }),
      healthStatus: 'unknown',
      createdAt: 1,
      updatedAt: 1,
    } satisfies ProviderRecord;

    await syncProviderToRegistry(record);

    expect(getProviderRegistry().getCuratedModels('deepseek')).toEqual([{ id: 'deepseek-v4-pro' }]);
  });

  it('applies parsed model curation to any provider exposing setCuratedModels', async () => {
    const setCuratedModels = mock(() => {});
    const provider = createMockProvider({ id: 'glm', setCuratedModels });
    getProviderRegistry().register(provider);
    const recordFor = (configJson: string | undefined) =>
      ({
        id: 'glm-record',
        providerId: 'glm',
        displayName: 'Z.ai',
        kind: 'built_in',
        authType: 'api_key',
        isEnabled: true,
        isDefault: false,
        sortOrder: 0,
        configJson,
        healthStatus: 'unknown',
        createdAt: 1,
        updatedAt: 1,
      }) satisfies ProviderRecord;

    await syncProviderToRegistry(recordFor(JSON.stringify({ models: [{ id: 'glm-5' }] })));
    expect(setCuratedModels).toHaveBeenCalledTimes(1);
    expect(setCuratedModels).toHaveBeenCalledWith([{ id: 'glm-5' }]);
    expect(getProviderRegistry().getCuratedModels('glm')).toEqual([{ id: 'glm-5' }]);

    await syncProviderToRegistry(recordFor(JSON.stringify({ models: [] })));
    expect(setCuratedModels).toHaveBeenCalledWith([]);
    expect(getProviderRegistry().getCuratedModels('glm')).toEqual([]);

    await syncProviderToRegistry(recordFor(undefined));
    expect(setCuratedModels).toHaveBeenCalledWith(undefined);
    expect(getProviderRegistry().getCuratedModels('glm')).toBeUndefined();
  });

  it('tells the provider whether its extra credits count, off unless saved as true', async () => {
    const setUseExtraCredits = mock((_use: boolean) => {});
    getProviderRegistry().register(createMockProvider({ id: 'command-code', setUseExtraCredits }));
    const sync = (configJson: string | undefined) =>
      syncProviderToRegistry({
        id: 'cc-record',
        providerId: 'command-code',
        displayName: 'Command Code',
        kind: 'built_in',
        authType: 'api_key',
        isEnabled: true,
        isDefault: false,
        sortOrder: 0,
        configJson,
        healthStatus: 'unknown',
        createdAt: 1,
        updatedAt: 1,
      });

    await sync(JSON.stringify({ useExtraCredits: true }));
    await sync(JSON.stringify({ useExtraCredits: 'yes' }));
    await sync(undefined);
    expect(setUseExtraCredits.mock.calls).toEqual([[true], [false], [false]]);
  });

  it('tells a custom server whether its extra credits count', async () => {
    const config = {
      id: 'cc',
      name: 'Command Code',
      baseUrl: 'https://api.commandcode.ai/provider/v1',
      models: [{ id: 'm', capabilities: { toolUse: true, vision: false, maxContextTokens: 1000 } }],
      defaultModelId: 'm',
    };
    const sync = (configJson?: string) =>
      syncProviderToRegistry({
        id: 'cc-record',
        providerId: 'custom:cc',
        displayName: 'Command Code',
        kind: 'custom_endpoint',
        authType: 'api_key',
        isEnabled: true,
        isDefault: false,
        sortOrder: 0,
        configJson,
        customEndpointConfigJson: JSON.stringify(config),
        healthStatus: 'unknown',
        createdAt: 1,
        updatedAt: 1,
      });
    const allowed = () =>
      (getProviderRegistry().get('custom:cc') as unknown as { useExtraCredits: boolean })
        .useExtraCredits;

    await sync(JSON.stringify({ useExtraCredits: true }));
    expect(allowed()).toBe(true);
    await sync(undefined);
    expect(allowed()).toBe(false);
  });

  it('re-fetches the catalog after sync brackets provider mutations with a fresh epoch', async () => {
    const staleModel: ModelInfo = {
      id: 'glm-old',
      name: 'GLM Old',
      alias: 'glm-old',
      family: 'glm',
      provider: 'glm',
      contextWindow: 128000,
      description: 'GLM Old',
      releaseDate: '',
      available: true,
    };
    const freshModel: ModelInfo = {
      id: 'glm-new',
      name: 'GLM New',
      alias: 'glm-new',
      family: 'glm',
      provider: 'glm',
      contextWindow: 128000,
      description: 'GLM New',
      releaseDate: '',
      available: true,
    };
    let currentModels: ModelInfo[] = [staleModel];
    const provider = createMockProvider({
      id: 'glm',
      getModels: mock(async () => {
        await new Promise((resolve) => setTimeout(resolve, 4));
        return [...currentModels];
      }),
      setCuratedModels: mock(() => {}),
      logout: mock(async () => {}),
      getCredentials: mock(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { type: 'api_key', apiKey: 'test-key' } satisfies ProviderCredentials;
      }),
      setCredentials: mock(() => {
        currentModels = [freshModel];
      }),
    });
    getProviderRegistry().register(provider);
    const record = {
      id: 'glm-record',
      providerId: 'glm',
      displayName: 'Z.ai',
      kind: 'built_in',
      authType: 'api_key',
      isEnabled: true,
      isDefault: false,
      sortOrder: 0,
      configJson: undefined,
      healthStatus: 'unknown',
      createdAt: 1,
      updatedAt: 1,
    } satisfies ProviderRecord;

    const catalogFetch = getProviderCatalogModels('glm', provider);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await syncProviderToRegistry(record, { type: 'api_key', apiKey: 'test-key' }, true);
    await catalogFetch;

    const models = await getProviderCatalogModels('glm', provider);
    expect(models.map((model) => model.id)).toEqual(['glm-new']);
  });
});

describe('removeProviderFromRegistry', () => {
  beforeEach(() => {
    resetProviderFactory();
    resetProviderRegistry();
  });
  afterEach(() => {
    resetProviderFactory();
    resetProviderRegistry();
  });

  it('calls logout before shutdown before unregister', async () => {
    const registry = getProviderRegistry();
    const provider = createMockProvider({ id: 'test-provider' });
    registry.register(provider);

    const callOrder: string[] = [];
    provider.logout = mock(async () => {
      callOrder.push('logout');
    });
    provider.shutdown = mock(async () => {
      callOrder.push('shutdown');
    });

    await removeProviderFromRegistry('test-provider');

    expect(callOrder).toEqual(['logout', 'shutdown']);
    expect(registry.has('test-provider')).toBe(false);
  });

  it('advances the provider catalog revision before removal awaits begin', async () => {
    const registry = getProviderRegistry();
    let epochDuringLogout: number | undefined;
    const provider = createMockProvider({
      id: 'test-provider',
      logout: mock(async () => {
        epochDuringLogout = getProviderCatalogEpoch('test-provider');
      }),
    });
    registry.register(provider);
    const before = getProviderCatalogEpoch('test-provider');

    await removeProviderFromRegistry('test-provider');

    expect(epochDuringLogout).toBeGreaterThan(before);
    expect(registry.has('test-provider')).toBe(false);
  });

  it('skips logout when provider has no logout method', async () => {
    const registry = getProviderRegistry();
    const provider = createMockProvider({
      id: 'test-provider',
      logout: undefined,
    });
    registry.register(provider);

    await removeProviderFromRegistry('test-provider');

    expect(provider.shutdown).toHaveBeenCalled();
    expect(registry.has('test-provider')).toBe(false);
  });

  it('skips logout but still shuts down and unregisters when preserveCredentials is set', async () => {
    const registry = getProviderRegistry();
    const provider = createMockProvider({ id: 'test-provider' });
    registry.register(provider);

    await removeProviderFromRegistry('test-provider', { preserveCredentials: true });

    expect(provider.logout).not.toHaveBeenCalled();
    expect(provider.shutdown).toHaveBeenCalled();
    expect(registry.has('test-provider')).toBe(false);
  });

  it('is a no-op when provider is not in registry', async () => {
    const registry = getProviderRegistry();
    expect(registry.has('missing')).toBe(false);

    await removeProviderFromRegistry('missing');
  });

  it('continues shutdown and unregister even when logout throws', async () => {
    const registry = getProviderRegistry();
    const provider = createMockProvider({ id: 'test-provider' });
    registry.register(provider);

    provider.logout = mock(async () => {
      throw new Error('logout failed');
    });

    await removeProviderFromRegistry('test-provider');

    expect(provider.shutdown).toHaveBeenCalled();
    expect(registry.has('test-provider')).toBe(false);
  });
});
