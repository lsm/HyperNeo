import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { resetProviderRegistry, getProviderRegistry } from '../../../../src/lib/providers/registry';
import {
  resetProviderFactory,
  syncCustomEndpointProviders,
} from '../../../../src/lib/providers/factory';
import { CustomEndpointProvider } from '../../../../src/lib/providers/custom-endpoint-provider';
import { getProviderCatalogEpoch } from '../../../../src/lib/model-service';
import type { CustomEndpointConfig } from '@hyperneo/shared';
import * as anthropicBridge from '../../../../src/lib/providers/anthropic-messages-bridge/server';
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

  it.each([
    ['anthropic-messages', 'anthropic-messages', 'normal'],
    ['anthropic-messages', 'anthropic-messages', 'retry'],
    ['ollama-native', 'ollama-native', 'normal'],
    ['anthropic-messages', 'ollama-native', 'normal'],
    ['ollama-native', 'anthropic-messages', 'normal'],
  ] as const)(
    'refreshes an existing SDK route from %s to %s (%s)',
    async (beforeType, afterType, mode) => {
      const serve = (label: string, type: typeof beforeType) =>
        createHttpWsServer({
          hostname: '127.0.0.1',
          port: 0,
          fetch: (request) => {
            const { pathname } = new URL(request.url);
            if (type === 'ollama-native') {
              if (
                pathname !== '/api/chat' ||
                request.headers.get('authorization') !== `Bearer synthetic-${label}`
              )
                return new Response(null, { status: 401 });
              return new Response(
                JSON.stringify({ message: { content: label }, done: true }) + '\n'
              );
            }
            return new Response(label, {
              status:
                pathname === '/v1/messages' &&
                request.headers.get('x-api-key') === `synthetic-${label}`
                  ? 200
                  : 401,
            });
          },
        });
      const before = await serve('before', beforeType);
      const after = await serve('after', afterType);
      try {
        const config: CustomEndpointConfig = {
          ...baseConfig,
          type: beforeType,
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
            body: JSON.stringify({
              model,
              messages: [{ role: 'user', content: 'Hello' }],
              max_tokens: 1,
              stream: true,
            }),
            headers: {
              Authorization: `Bearer ${ANTHROPIC_AUTH_TOKEN}`,
              'Content-Type': 'application/json',
            },
          });
        const first = await send();
        expect(first.status).toBe(200);
        expect(await first.text()).toContain('before');

        await syncCustomEndpointProviders([
          {
            ...config,
            type: afterType,
            baseUrl: `http://127.0.0.1:${after.port}`,
            apiKey: 'synthetic-after',
          },
        ]);
        if (mode === 'retry') {
          const refresh = spyOn(
            anthropicBridge,
            'createAnthropicMessagesBridgeServer'
          ).mockImplementationOnce(async () => {
            throw new Error('Synthetic transient bridge refresh failure');
          });
          try {
            const response = await send().catch(() => null);
            expect(response?.ok ?? false).toBe(false);
            expect(refresh).toHaveBeenCalledTimes(1);
            await response?.body?.cancel();
          } finally {
            refresh.mockRestore();
          }
        }
        const second = await send();
        expect(second.status).toBe(200);
        expect(await second.text()).toContain('after');

        await syncCustomEndpointProviders([]);
        await expect(send()).rejects.toThrow();
      } finally {
        await syncCustomEndpointProviders([]);
        before.stop(true);
        after.stop(true);
      }
    }
  );

  it('updates the provider address', async () => {
    await syncCustomEndpointProviders([baseConfig]);
    await syncCustomEndpointProviders([{ ...baseConfig, baseUrl: 'http://localhost:9999/v1' }]);
    const second = getProviderRegistry().get('custom:lmstudio') as CustomEndpointProvider;
    expect(second.getConfig().baseUrl).toBe('http://localhost:9999/v1');
  });

  it('updates model capabilities', async () => {
    await syncCustomEndpointProviders([baseConfig]);
    await syncCustomEndpointProviders([
      {
        ...baseConfig,
        models: [{ id: 'qwen2.5-7b', capabilities: { toolUse: false, vision: true } }],
      },
    ]);
    const second = getProviderRegistry().get('custom:lmstudio') as CustomEndpointProvider;
    expect(second.capabilities).toMatchObject({ functionCalling: false, vision: true });
  });

  it('updates custom headers', async () => {
    await syncCustomEndpointProviders([{ ...baseConfig, headers: { 'X-Org': 'acme' } }]);
    await syncCustomEndpointProviders([{ ...baseConfig, headers: { 'X-Org': 'beta' } }]);
    const second = getProviderRegistry().get('custom:lmstudio') as CustomEndpointProvider;
    expect(second.getConfig().headers).toEqual({ 'X-Org': 'beta' });
  });

  it('updates the upstream model alias', async () => {
    await syncCustomEndpointProviders([
      { ...baseConfig, models: [{ id: 'm', providerModelId: 'upstream-a' }] },
    ]);
    await syncCustomEndpointProviders([
      { ...baseConfig, models: [{ id: 'm', providerModelId: 'upstream-b' }] },
    ]);
    const second = getProviderRegistry().get('custom:lmstudio') as CustomEndpointProvider;
    expect(second.getConfig().models[0].providerModelId).toBe('upstream-b');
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
    await syncCustomEndpointProviders([baseConfig, { ...other, name: 'vLLM (renamed)' }]);
    const lmSecond = getProviderRegistry().get('custom:lmstudio');
    const vllmSecond = getProviderRegistry().get('custom:vllm');
    expect(lmSecond).toBe(lmFirst);
    expect(vllmSecond?.displayName).toBe('vLLM (renamed)');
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
