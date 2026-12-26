import { describe, expect, it, mock } from 'bun:test';
import { vi } from 'vitest';
import { DeepSeekProvider } from '../../../../src/lib/providers/deepseek-provider';
import { GlmProvider } from '../../../../src/lib/providers/glm-provider';
import { KimiProvider } from '../../../../src/lib/providers/kimi-provider';
import { MinimaxProvider } from '../../../../src/lib/providers/minimax-provider';
import { OllamaProvider } from '../../../../src/lib/providers/ollama-provider';
import { OpencodeProvider } from '../../../../src/lib/providers/opencode-provider';
import { OpenRouterProvider } from '../../../../src/lib/providers/openrouter-provider';

vi.mock('../../../../src/lib/providers/ollama-bridge-server', () => ({
  createOllamaAnthropicBridgeServer: async () => ({ port: 41_001, stop: () => {} }),
}));

function respond(status: number, ids: string[] = []): typeof fetch {
  return mock(
    async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status })
  ) as unknown as typeof fetch;
}

const keyed = {
  glm: (fetchImpl = respond(200)) => new GlmProvider({ GLM_API_KEY: 'key' }, fetchImpl),
  deepseek: (fetchImpl = respond(200)) =>
    new DeepSeekProvider({ DEEPSEEK_API_KEY: 'key' }, fetchImpl),
  minimax: (fetchImpl = respond(200)) => new MinimaxProvider({ MINIMAX_API_KEY: 'key' }, fetchImpl),
  kimi: (fetchImpl = respond(200)) =>
    new KimiProvider({ KIMI_API_KEY: 'key' }, undefined, fetchImpl),
};

describe('missing key errors', () => {
  const kimi = 'Kimi API key not configured. Set KIMI_API_KEY or MOONSHOT_API_KEY.';

  it.each([
    ['Z.ai API key not configured', () => new GlmProvider({}), 'glm-5-turbo'],
    ['DeepSeek API key not configured', () => new DeepSeekProvider({}), 'deepseek-v4-pro'],
    ['MiniMax API key not configured', () => new MinimaxProvider({}), 'MiniMax-M2.7'],
    [kimi, () => new KimiProvider({}), 'kimi-for-coding'],
    ['OpenCode Go API key not configured', () => new OpencodeProvider({}), 'minimax-m3'],
    [
      'OpenRouter API key not configured. Set OPENROUTER_API_KEY.',
      () => new OpenRouterProvider({}),
      'openrouter/auto',
    ],
    [
      'Ollama Cloud API key not configured. Set OLLAMA_CLOUD_API_KEY.',
      () => new OllamaProvider({ kind: 'cloud', env: {} }),
      'gpt-oss:120b-cloud',
    ],
  ])('buildSdkConfig throws "%s"', (message, make, modelId) => {
    expect(() => make().buildSdkConfig(modelId)).toThrow(new Error(message));
  });

  it.each([
    ['Z.ai API key not configured', () => new GlmProvider({})],
    ['DeepSeek API key not configured', () => new DeepSeekProvider({})],
    ['MiniMax API key not configured', () => new MinimaxProvider({})],
    [kimi, () => new KimiProvider({})],
    ['OpenCode Go API key not configured', () => new OpencodeProvider({})],
  ])('listRemoteModels rejects "%s"', async (message, make) => {
    await expect(make().listRemoteModels()).rejects.toThrow(new Error(message));
  });
});

describe('rejected key errors', () => {
  it.each([
    ['Z.ai', 'glm'],
    ['DeepSeek', 'deepseek'],
    ['MiniMax', 'minimax'],
    ['Kimi', 'kimi'],
  ] as const)('%s names itself in the credential probe error', async (name, id) => {
    await expect(keyed[id](respond(401)).getModels()).rejects.toThrow(
      new Error(`${name} API key rejected (HTTP 401)`)
    );
  });
});

describe('credential change during model discovery', () => {
  it.each([
    ['Z.ai', (fetchImpl: typeof fetch) => new GlmProvider({}, fetchImpl), 'glm-5'],
    ['DeepSeek', (fetchImpl: typeof fetch) => new DeepSeekProvider({}, fetchImpl), 'deepseek-x'],
    [
      'OpenRouter',
      (fetchImpl: typeof fetch) => new OpenRouterProvider({}, fetchImpl),
      'openai/gpt-5',
    ],
  ] as const)('%s rejects the stale result', async (name, make, modelId) => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = make((async () => {
      await gate;
      return Response.json({ data: [{ id: modelId }] });
    }) as unknown as typeof fetch);
    provider.setCredentials({ type: 'api_key', apiKey: 'sk-or-first' });

    const pending = provider.listRemoteModels();
    provider.setCredentials({ type: 'api_key', apiKey: 'sk-or-second' });
    release();

    await expect(pending).rejects.toThrow(
      new Error(`${name} credentials changed during model discovery`)
    );
  });
});

describe('model list caching', () => {
  it('MiniMax never caches a list fetched from a custom base URL', async () => {
    const fetchImpl = respond(200, ['MiniMax-M2.7']);
    const provider = keyed.minimax(fetchImpl);

    await provider.listRemoteModels({ baseUrl: 'https://proxy.example.com' });
    await provider.listRemoteModels();

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('OpenCode serves its cache unless forced', async () => {
    const fetchImpl = mock(async (url: unknown) =>
      Response.json(String(url).endsWith('/models') ? { data: [{ id: 'minimax-m3' }] } : {})
    );
    const provider = new OpencodeProvider(
      { OPENCODE_API_KEY: 'key' },
      fetchImpl as unknown as typeof fetch
    );
    const listCalls = () =>
      fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/models')).length;

    await provider.listRemoteModels();
    await provider.listRemoteModels();
    expect(listCalls()).toBe(1);

    await provider.listRemoteModels({ force: true });
    expect(listCalls()).toBe(2);
  });
});

describe('SDK env differences', () => {
  it('DeepSeek blanks ANTHROPIC_API_KEY and routes every tier to the model', () => {
    expect(keyed.deepseek().buildSdkConfig('deepseek-v4-flash').envVars).toStrictEqual({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'key',
      ANTHROPIC_API_KEY: '',
      API_TIMEOUT_MS: '900000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-flash',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-flash',
    });
  });

  it('OpenCode messages models go straight to the gateway', () => {
    const provider = new OpencodeProvider({ OPENCODE_API_KEY: 'key' });

    expect(provider.buildSdkConfig('minimax-m3', { sessionId: 's1' }).envVars).toStrictEqual({
      ANTHROPIC_BASE_URL: 'https://opencode.ai/zen/go',
      ANTHROPIC_AUTH_TOKEN: 'key',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_CUSTOM_HEADERS: 'User-Agent: hyperneo/1.0\nx-opencode-session: s1',
      API_TIMEOUT_MS: '900000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(provider.contextWindowFor('minimax-m3')),
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'minimax-m3',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'minimax-m3',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'minimax-m3',
    });
  });

  it('OpenCode bridged models require a started bridge', () => {
    const provider = new OpencodeProvider({ OPENCODE_API_KEY: 'key' });

    expect(() => provider.buildSdkConfig('glm-5.1')).toThrow(
      new Error(
        "opencode: bridge not started for model 'glm-5.1'. " +
          'Await ensureBridgeStarted() before calling buildSdkConfig().'
      )
    );
  });

  it('OpenCode bridged models route through the local bridge', async () => {
    const provider = new OpencodeProvider({ OPENCODE_API_KEY: 'key' }, respond(200), {
      bridgeFactory: () => ({ port: 41_000, stop: () => {} }),
    });
    await provider.ensureBridgeStarted('glm-5.1', { sessionId: 's1' });

    expect(provider.buildSdkConfig('glm-5.1', { sessionId: 's1' }).envVars).toStrictEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:41000',
      ANTHROPIC_AUTH_TOKEN: OpencodeProvider.sessionAuthToken('s1'),
      ANTHROPIC_API_KEY: '',
      API_TIMEOUT_MS: '900000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(provider.contextWindowFor('glm-5.1')),
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.1',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.1',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.1',
    });
  });

  it('Ollama requires a started bridge', () => {
    const provider = new OllamaProvider({ kind: 'local', env: {} });

    expect(() => provider.buildSdkConfig('llama3.2:latest')).toThrow(
      new Error(
        'OllamaProvider: bridge not started. ' +
          'Await ensureBridgeStarted() before calling buildSdkConfig().'
      )
    );
  });

  it('Ollama blanks ANTHROPIC_API_KEY behind its bridge', async () => {
    const provider = new OllamaProvider({ kind: 'local', env: {} });
    await provider.ensureBridgeStarted('llama3.2:latest');

    expect(provider.buildSdkConfig('llama3.2:latest').envVars).toStrictEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:41001',
      ANTHROPIC_AUTH_TOKEN: 'ollama-bridge',
      ANTHROPIC_API_KEY: '',
      API_TIMEOUT_MS: '900000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'llama3.2:latest',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'llama3.2:latest',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'llama3.2:latest',
    });
    await provider.shutdown();
  });

  it.each([
    [
      'a key that is not an OpenRouter key',
      { OPENROUTER_API_KEY: 'plain' },
      'OPENROUTER_API_KEY does not look like an OpenRouter key (expected sk-or-...).',
    ],
    [
      'a model outside the allowlist',
      { OPENROUTER_API_KEY: 'sk-or-key', OPENROUTER_ALLOWED_MODELS: 'a/b' },
      "OpenRouter model 'c/d' is not in the configured allowlist. " +
        'Update it in Settings → Models → OpenRouter Model Allowlist.',
    ],
  ])('OpenRouter rejects %s', (_case, env, message) => {
    expect(() => new OpenRouterProvider(env).buildSdkConfig('c/d')).toThrow(new Error(message));
  });

  it('Kimi rejects an OpenAI-compatible base URL', () => {
    expect(() =>
      keyed.kimi().buildSdkConfig('kimi-for-coding', { baseUrl: 'https://api.moonshot.ai/v1' })
    ).toThrow(
      new Error(
        'Kimi base URL https://api.moonshot.ai/v1 appears to be a Moonshot OpenAI-compatible ' +
          '/v1 endpoint. Use the Kimi Code Anthropic-compatible endpoint ' +
          '(e.g. https://api.moonshot.ai/anthropic) instead.'
      )
    );
  });
});
