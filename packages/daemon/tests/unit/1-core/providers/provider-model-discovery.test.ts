import { describe, expect, it } from 'bun:test';
import { DeepSeekProvider } from '../../../../src/lib/providers/deepseek-provider';
import { GlmProvider } from '../../../../src/lib/providers/glm-provider';
import { KimiProvider } from '../../../../src/lib/providers/kimi-provider';
import { MinimaxProvider } from '../../../../src/lib/providers/minimax-provider';
import { OllamaProvider } from '../../../../src/lib/providers/ollama-provider';
import { OpencodeProvider } from '../../../../src/lib/providers/opencode-provider';

const cases = [
  {
    Provider: GlmProvider,
    env: 'GLM_API_KEY',
    modelId: 'glm-99',
    missingKey: 'Z.ai API key not configured',
    listUrl: 'https://open.bigmodel.cn/api/paas/v4/models',
    stale: 'Z.ai credentials changed during model discovery',
    customUrlSkipsCache: false,
  },
  {
    Provider: MinimaxProvider,
    env: 'MINIMAX_API_KEY',
    modelId: 'MiniMax-M9',
    missingKey: 'MiniMax API key not configured',
    listUrl: 'https://api.minimax.io/v1/models',
    stale: null,
    customUrlSkipsCache: true,
  },
  {
    Provider: KimiProvider,
    env: 'KIMI_API_KEY',
    modelId: 'kimi-k9',
    missingKey: 'Kimi API key not configured. Set KIMI_API_KEY or MOONSHOT_API_KEY.',
    listUrl: 'https://api.kimi.com/coding/v1/models',
    stale: null,
    customUrlSkipsCache: true,
  },
  {
    Provider: DeepSeekProvider,
    env: 'DEEPSEEK_API_KEY',
    modelId: 'deepseek-v9',
    missingKey: 'DeepSeek API key not configured',
    listUrl: 'https://api.deepseek.com/models',
    stale: 'DeepSeek credentials changed during model discovery',
    customUrlSkipsCache: false,
  },
  {
    Provider: OpencodeProvider,
    env: 'OPENCODE_API_KEY',
    modelId: 'glm-99',
    missingKey: 'OpenCode Go API key not configured',
    listUrl: 'https://opencode.ai/zen/go/v1/models',
    stale: null,
    customUrlSkipsCache: false,
  },
];

function fakeFetch(ids: string[], duringList?: () => void) {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    if (!url.endsWith('/models')) return Response.json({});
    duringList?.();
    return Response.json({ data: ids.map((id) => ({ id })) });
  }) as typeof fetch;
  const lists = () => requests.filter((request) => request.url.endsWith('/models'));
  return { impl, requests, lists };
}

function kimi(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) {
  return new KimiProvider(env, undefined, fetchImpl);
}

describe.each(cases)('$env listRemoteModels', (entry) => {
  const { Provider, env, modelId } = entry;
  const make = (vars: NodeJS.ProcessEnv, fetchImpl: typeof fetch) =>
    Provider === KimiProvider ? kimi(vars, fetchImpl) : new Provider(vars, fetchImpl as never);

  it('rejects without a key and sends nothing', async () => {
    const fetched = fakeFetch([modelId]);
    const provider = make({}, fetched.impl);

    await expect(provider.listRemoteModels()).rejects.toThrow(new Error(entry.missingKey));
    expect(fetched.requests).toEqual([]);
  });

  it('requests its own list URL with the key and caches until forced', async () => {
    const fetched = fakeFetch([modelId]);
    const provider = make({ [env]: 'test-key' }, fetched.impl);

    const first = await provider.listRemoteModels();
    const second = await provider.listRemoteModels();
    await provider.listRemoteModels({ force: true });

    expect(first.map((model) => model.id)).toEqual([modelId]);
    expect(second).toEqual(first);
    expect(fetched.lists().map((request) => request.url)).toEqual([entry.listUrl, entry.listUrl]);
    expect(fetched.lists()[0].headers.Authorization).toBe('Bearer test-key');
  });

  it('drops the cache when the model cache is cleared', async () => {
    const fetched = fakeFetch([modelId]);
    const provider = make({ [env]: 'test-key' }, fetched.impl);

    await provider.listRemoteModels();
    provider.clearModelCache();
    await provider.listRemoteModels();

    expect(fetched.lists()).toHaveLength(2);
  });

  it('handles a custom base URL', async () => {
    const fetched = fakeFetch([modelId]);
    const provider = make({ [env]: 'test-key' }, fetched.impl);
    const baseUrl = 'https://proxy.test/v1';

    await provider.listRemoteModels({ baseUrl });
    await provider.listRemoteModels({ baseUrl });

    const custom = `${baseUrl}/models`;
    expect(fetched.lists().map((request) => request.url)).toEqual(
      entry.customUrlSkipsCache ? [custom, custom] : [entry.listUrl]
    );
  });

  it('handles credentials that change during the request', async () => {
    let change = () => {};
    const fetched = fakeFetch([modelId], () => change());
    const provider = make({}, fetched.impl);
    provider.setCredentials({ type: 'api_key', apiKey: 'first-key' });
    change = () => provider.setCredentials({ type: 'api_key', apiKey: 'second-key' });

    if (entry.stale) {
      await expect(provider.listRemoteModels()).rejects.toThrow(new Error(entry.stale));
    } else {
      expect((await provider.listRemoteModels()).map((model) => model.id)).toEqual([modelId]);
    }
  });
});

describe('provider differences in model discovery', () => {
  it('OpenCode sends its client headers and skips the catalogue without a key', async () => {
    const fetched = fakeFetch(['glm-99']);
    const provider = new OpencodeProvider({ OPENCODE_API_KEY: 'test-key' }, fetched.impl);

    await provider.listRemoteModels();

    expect(fetched.lists()[0].headers).toEqual({
      Authorization: 'Bearer test-key',
      ...OpencodeProvider.clientHeaders(),
    });
  });

  it('DeepSeek fills an empty fresh list with curated models, not a cached one', async () => {
    const provider = new DeepSeekProvider({ DEEPSEEK_API_KEY: 'test-key' }, fakeFetch([]).impl);
    provider.setCuratedModels([{ id: 'deepseek-curated', name: 'Curated' }]);

    const fresh = await provider.listRemoteModels();
    const cached = await provider.listRemoteModels();

    expect(fresh.map((model) => model.id)).toEqual(['deepseek-curated']);
    expect(cached).toEqual([]);
  });

  it('Kimi fills an empty list with curated models, fresh or cached', async () => {
    const provider = kimi({ KIMI_API_KEY: 'test-key' }, fakeFetch([]).impl);
    provider.setCuratedModels([{ id: 'kimi-curated', name: 'Curated' }]);

    const fresh = await provider.listRemoteModels();
    const cached = await provider.listRemoteModels();

    expect(fresh.map((model) => model.id)).toEqual(['kimi-curated']);
    expect(cached).toEqual(fresh);
    expect(await provider.listRemoteModels({ discoveryOnly: true })).toEqual([]);
  });

  it('GLM leaves ANTHROPIC_API_KEY unset', () => {
    const provider = new GlmProvider({ GLM_API_KEY: 'test-key' });

    expect(provider.buildSdkConfig('glm-5').envVars).not.toHaveProperty('ANTHROPIC_API_KEY');
  });
});

function ollamaCloud(env: NodeJS.ProcessEnv, names: string[]) {
  const keys: Array<string | undefined> = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    keys.push((init?.headers as Record<string, string> | undefined)?.Authorization);
    return Response.json({ models: names.map((name) => ({ name })) });
  }) as typeof fetch;
  return { provider: new OllamaProvider({ kind: 'cloud', env, fetchImpl }), keys };
}

describe('Ollama model discovery', () => {
  it('returns nothing and sends nothing for Cloud without a key', async () => {
    const { provider, keys } = ollamaCloud({}, ['gpt-oss:120b-cloud']);

    expect(await provider.listRemoteModels()).toEqual([]);
    expect(keys).toEqual([]);
  });

  it('caches until forced, cleared or given new credentials', async () => {
    const { provider, keys } = ollamaCloud({}, ['gpt-oss:120b-cloud']);
    provider.setCredentials({ type: 'api_key', apiKey: 'stored-key' });

    await provider.listRemoteModels();
    await provider.listRemoteModels();
    await provider.listRemoteModels({ force: true });
    provider.clearModelCache();
    await provider.listRemoteModels();
    provider.setCredentials({ type: 'api_key', apiKey: 'stored-key' });
    await provider.listRemoteModels();

    expect(keys).toEqual(Array(4).fill('Bearer stored-key'));
  });

  it('prefers the trimmed environment key over the stored one', async () => {
    const { provider, keys } = ollamaCloud({ OLLAMA_CLOUD_API_KEY: ' env-key ' }, []);
    provider.setCredentials({ type: 'api_key', apiKey: 'stored-key' });

    await provider.listRemoteModels();

    expect(keys).toEqual(['Bearer env-key']);
    expect(provider.getCredentials()).toEqual({ type: 'api_key', apiKey: 'stored-key' });
  });

  it('caches the fallback models for an empty list and shares them with getModels', async () => {
    const { provider, keys } = ollamaCloud({ OLLAMA_CLOUD_API_KEY: 'env-key' }, []);

    const listed = await provider.listRemoteModels();
    const read = await provider.getModels();
    await provider.shutdown();

    expect(listed.length).toBeGreaterThan(0);
    expect(read).toBe(listed);
    expect(keys).toEqual(['Bearer env-key']);
  });
});
