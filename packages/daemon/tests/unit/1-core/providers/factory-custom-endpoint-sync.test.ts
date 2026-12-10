import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { resetProviderRegistry, getProviderRegistry } from '../../../../src/lib/providers/registry';
import {
  resetProviderFactory,
  syncCustomEndpointProviders,
} from '../../../../src/lib/providers/factory';
import { CustomEndpointProvider } from '../../../../src/lib/providers/custom-endpoint-provider';
import { getProviderCatalogEpoch } from '../../../../src/lib/model-service';
import type { CustomEndpointConfig } from '@hyperneo/shared';
import { createHttpWsServer } from '../../../../src/lib/runtime-server';

const baseConfig: CustomEndpointConfig = {
  id: 'lmstudio',
  name: 'LM Studio',
  baseUrl: 'http://localhost:1234/v1',
  models: [{ id: 'qwen2.5-7b', capabilities: { toolUse: true } }],
};

describe('syncCustomEndpointProviders - diff skip', () => {
  beforeEach(() => {
    resetProviderFactory();
    resetProviderRegistry();
  });
  afterEach(() => {
    resetProviderFactory();
    resetProviderRegistry();
  });

  it('keeps the same provider instance when the config is unchanged', async () => {
    await syncCustomEndpointProviders([baseConfig]);
    const first = getProviderRegistry().get('custom:lmstudio') as CustomEndpointProvider;
    expect(first).toBeInstanceOf(CustomEndpointProvider);
    await syncCustomEndpointProviders([baseConfig]);
    const second = getProviderRegistry().get('custom:lmstudio');
    expect(second).toBe(first);
  });

  it('routes an existing SDK connection to the edited address and key', async () => {
    const serve = (label: string) =>
      createHttpWsServer({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request) =>
          new Response(label, {
            status: request.headers.get('x-api-key') === `synthetic-${label}` ? 200 : 401,
          }),
      });
    const before = await serve('before');
    const after = await serve('after');
    try {
      const config: CustomEndpointConfig = {
        ...baseConfig,
        type: 'anthropic-messages',
        baseUrl: `http://127.0.0.1:${before.port}`,
        apiKey: 'synthetic-before',
      };
      await syncCustomEndpointProviders([config]);
      const provider = getProviderRegistry().get('custom:lmstudio') as CustomEndpointProvider;
      const model = config.models[0].id;
      await provider.ensureBridgeStarted(model);
      const { ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN } = provider.buildSdkConfig(model).envVars;
      const send = () =>
        fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
          method: 'POST',
          body: JSON.stringify({ model, messages: [], max_tokens: 1 }),
          headers: {
            Authorization: `Bearer ${ANTHROPIC_AUTH_TOKEN}`,
            'Content-Type': 'application/json',
          },
        });
      const first = await send();
      expect(first.status).toBe(200);
      expect(await first.text()).toBe('before');

      await syncCustomEndpointProviders([
        { ...config, baseUrl: `http://127.0.0.1:${after.port}`, apiKey: 'synthetic-after' },
      ]);
      const second = await send();
      expect(second.status).toBe(200);
      expect(await second.text()).toBe('after');

      await syncCustomEndpointProviders([]);
      await expect(send()).rejects.toThrow();
    } finally {
      await syncCustomEndpointProviders([]);
      before.stop(true);
      after.stop(true);
    }
  });

  it('rebuilds the provider when its config changes', async () => {
    await syncCustomEndpointProviders([baseConfig]);
    const first = getProviderRegistry().get('custom:lmstudio');
    await syncCustomEndpointProviders([{ ...baseConfig, baseUrl: 'http://localhost:9999/v1' }]);
    const second = getProviderRegistry().get('custom:lmstudio');
    expect(second).not.toBe(first);
  });

  it('rebuilds the provider when a nested model capability changes', async () => {
    await syncCustomEndpointProviders([baseConfig]);
    const first = getProviderRegistry().get('custom:lmstudio');
    await syncCustomEndpointProviders([
      {
        ...baseConfig,
        models: [{ id: 'qwen2.5-7b', capabilities: { toolUse: false, vision: true } }],
      },
    ]);
    const second = getProviderRegistry().get('custom:lmstudio');
    expect(second).not.toBe(first);
  });

  it('rebuilds the provider when headers change', async () => {
    await syncCustomEndpointProviders([{ ...baseConfig, headers: { 'X-Org': 'acme' } }]);
    const first = getProviderRegistry().get('custom:lmstudio');
    await syncCustomEndpointProviders([{ ...baseConfig, headers: { 'X-Org': 'beta' } }]);
    const second = getProviderRegistry().get('custom:lmstudio');
    expect(second).not.toBe(first);
  });

  it('rebuilds the provider when providerModelId on a model changes', async () => {
    await syncCustomEndpointProviders([
      { ...baseConfig, models: [{ id: 'm', providerModelId: 'upstream-a' }] },
    ]);
    const first = getProviderRegistry().get('custom:lmstudio');
    await syncCustomEndpointProviders([
      { ...baseConfig, models: [{ id: 'm', providerModelId: 'upstream-b' }] },
    ]);
    const second = getProviderRegistry().get('custom:lmstudio');
    expect(second).not.toBe(first);
  });

  it('leaves untouched providers in place when an unrelated endpoint is edited', async () => {
    const other: CustomEndpointConfig = {
      id: 'vllm',
      name: 'vLLM',
      baseUrl: 'http://localhost:8000/v1',
      models: [{ id: 'meta-llama' }],
    };
    await syncCustomEndpointProviders([baseConfig, other]);
    const lmFirst = getProviderRegistry().get('custom:lmstudio');
    const vllmFirst = getProviderRegistry().get('custom:vllm');
    await syncCustomEndpointProviders([baseConfig, { ...other, name: 'vLLM (renamed)' }]);
    const lmSecond = getProviderRegistry().get('custom:lmstudio');
    const vllmSecond = getProviderRegistry().get('custom:vllm');
    expect(lmSecond).toBe(lmFirst);
    expect(vllmSecond).not.toBe(vllmFirst);
  });

  it('shuts down providers removed from the config list', async () => {
    await syncCustomEndpointProviders([baseConfig]);
    expect(getProviderRegistry().get('custom:lmstudio')).toBeDefined();
    await syncCustomEndpointProviders([]);
    expect(getProviderRegistry().get('custom:lmstudio')).toBeUndefined();
  });
});

describe('syncCustomEndpointProviders - catalog revision invalidation', () => {
  beforeEach(() => {
    resetProviderFactory();
    resetProviderRegistry();
  });
  afterEach(() => {
    resetProviderFactory();
    resetProviderRegistry();
  });

  it('advances the provider catalog revision when an endpoint is edited', async () => {
    await syncCustomEndpointProviders([baseConfig]);
    const before = getProviderCatalogEpoch('custom:lmstudio');

    await syncCustomEndpointProviders([{ ...baseConfig, baseUrl: 'http://localhost:9999/v1' }]);

    expect(getProviderCatalogEpoch('custom:lmstudio')).toBeGreaterThan(before);
  });

  it('advances the provider catalog revision when an endpoint is removed', async () => {
    await syncCustomEndpointProviders([baseConfig]);
    const before = getProviderCatalogEpoch('custom:lmstudio');

    await syncCustomEndpointProviders([]);

    expect(getProviderCatalogEpoch('custom:lmstudio')).toBeGreaterThan(before);
  });
});
