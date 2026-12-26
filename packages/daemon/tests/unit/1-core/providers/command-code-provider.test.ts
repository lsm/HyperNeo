import { describe, expect, test } from 'bun:test';
import type { Provider } from '@hyperneo/shared/provider';
import { resolveQueryProvider } from '../../../../src/lib/providers/registry.ts';
import { CommandCodeProvider } from '../../../../src/lib/providers/command-code-provider.ts';

const KEY = 'synthetic-command-code-key';
const MESSAGES = 'claude-sonnet-5-5';
const CHAT = 'zai-org/GLM-5.4';

const catalog = {
  data: [
    {
      id: MESSAGES,
      name: 'Claude Sonnet 5.5',
      context_length: 1_000_000,
      supported_endpoints: ['/messages'],
    },
    {
      id: CHAT,
      name: 'GLM-5.4',
      context_length: 900_000,
      supported_endpoints: ['/chat/completions', '/responses'],
    },
    { id: 'responses-only', supported_endpoints: ['/responses'] },
  ],
};

interface Call {
  url: string;
  headers: Headers;
  body?: string;
}

function setup(routes: { probe?: number; models?: () => Response } = {}) {
  const calls: Call[] = [];
  const configs: Record<string, unknown>[] = [];
  const stopped: number[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers), body: init?.body as string });
    if (url.endsWith('/models')) return routes.models?.() ?? Response.json(catalog);
    return new Response('{}', { status: routes.probe ?? 200 });
  }) as unknown as typeof fetch;
  const provider = new CommandCodeProvider({}, fetchImpl, {
    bridgeFactory: (config) => {
      configs.push(config);
      const port = 41_000 + configs.length;
      return { port, stop: () => stopped.push(port) };
    },
  });
  provider.setCredentials({ type: 'api_key', apiKey: KEY });
  return { provider, calls, configs, stopped };
}

describe('CommandCodeProvider', () => {
  test('lists the models it can serve, after checking the key', async () => {
    const { provider, calls } = setup();

    const models = await provider.getModels();

    expect(models.map(({ id, contextWindow }) => [id, contextWindow])).toEqual([
      [MESSAGES, 1_000_000],
      [CHAT, 900_000],
    ]);
    expect(calls.map(({ url }) => url)).toEqual([
      'https://api.commandcode.ai/provider/v1/models',
      'https://api.commandcode.ai/provider/v1/messages',
    ]);
    expect(calls[1].headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(calls[1].headers.get('CommandCode-Session-Id')).toBe('hyperneo-daemon');
    expect(calls[0].headers.get('authorization')).toBeNull();
    expect(calls[0].headers.get('CommandCode-Session-Id')).toBe('hyperneo-daemon');
    await provider.getModels();
    expect(calls).toHaveLength(2);
  });

  test('refuses a key without API access, also on a forced refresh', async () => {
    const { provider } = setup({ probe: 403 });
    await expect(provider.getModels()).rejects.toThrow('HTTP 403');
    await expect(provider.listRemoteModels({ force: true })).rejects.toThrow('HTTP 403');
  });

  test('offers the built-in list when the model list cannot be read', async () => {
    const { provider } = setup({ models: () => new Response('', { status: 500 }) });

    expect((await provider.getModels()).map(({ id }) => id)).toContain(CHAT);
  });

  test('sends a messages model straight to Command Code with the session id', async () => {
    const { provider, configs } = setup();
    await provider.ensureBridgeStarted(MESSAGES, { sessionId: 'session-1' });

    const { envVars } = provider.buildSdkConfig(MESSAGES, { sessionId: 'session-1' });

    expect(configs).toEqual([]);
    expect(envVars).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.commandcode.ai/provider',
      ANTHROPIC_AUTH_TOKEN: KEY,
      ANTHROPIC_CUSTOM_HEADERS: 'CommandCode-Session-Id: session-1',
      ANTHROPIC_DEFAULT_SONNET_MODEL: MESSAGES,
    });
  });

  test('blanks ANTHROPIC_API_KEY and routes every tier to the chosen model', async () => {
    const { provider } = setup();
    await provider.ensureBridgeStarted(MESSAGES, { sessionId: 'session-1' });

    expect(provider.buildSdkConfig(MESSAGES, { sessionId: 'session-1' }).envVars).toStrictEqual({
      ANTHROPIC_BASE_URL: 'https://api.commandcode.ai/provider',
      ANTHROPIC_AUTH_TOKEN: KEY,
      ANTHROPIC_CUSTOM_HEADERS: 'CommandCode-Session-Id: session-1',
      ANTHROPIC_API_KEY: '',
      API_TIMEOUT_MS: '900000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: MESSAGES,
      ANTHROPIC_DEFAULT_SONNET_MODEL: MESSAGES,
      ANTHROPIC_DEFAULT_OPUS_MODEL: MESSAGES,
    });
  });

  test('refuses to build a config without a key', () => {
    expect(() => new CommandCodeProvider({}).buildSdkConfig(MESSAGES)).toThrow(
      new Error('Command Code API key not configured')
    );
  });

  test('sends a chat model through one local bridge that keeps the key', async () => {
    const { provider, configs } = setup();
    await Promise.all([
      provider.ensureBridgeStarted(CHAT, { sessionId: 'session-1' }),
      provider.ensureBridgeStarted(CHAT, { sessionId: 'session-2' }),
    ]);

    const { envVars } = provider.buildSdkConfig(CHAT, { sessionId: 'session-1' });

    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      baseUrl: 'https://api.commandcode.ai/provider/v1',
      apiKey: KEY,
      sessionTokenPrefix: 'command-code',
      modelContextWindow: 900_000,
    });
    const headers = configs[0].sessionHeaders as (id: string) => Record<string, string>;
    expect(headers('session-2')).toEqual({ 'CommandCode-Session-Id': 'session-2' });
    expect(envVars).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:41001',
      ANTHROPIC_AUTH_TOKEN: 'command-code:session-1',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000',
    });
    expect(JSON.stringify(envVars)).not.toContain(KEY);
  });

  test('checks the key with a listed model, and accepts a key that lacks that model', async () => {
    const { provider, calls } = setup({ probe: 404 });

    expect(await provider.getModels()).toHaveLength(2);
    expect(JSON.parse(calls[1].body!).model).toBe(MESSAGES);
  });

  test('refuses a model whose format it does not know', async () => {
    const down = setup({ models: () => new Response('', { status: 500 }) }).provider;
    await expect(down.ensureBridgeStarted('new/messages-model')).rejects.toThrow(
      'model list could not be read'
    );
    await expect(setup().provider.ensureBridgeStarted('gone/model')).rejects.toThrow(
      'does not offer'
    );
  });

  test('does not wait for a failing model list on every start', async () => {
    const { provider, calls, configs } = setup({ models: () => new Response('', { status: 500 }) });
    await provider.ensureBridgeStarted(CHAT);
    await provider.ensureBridgeStarted(CHAT, { apiKey: 'another-key' });

    expect(configs).toHaveLength(2);
    expect(calls.filter(({ url }) => url.endsWith('/models'))).toHaveLength(1);
  });

  test('leaves unpinned Claude models to Anthropic and serves them when chosen', async () => {
    const { provider } = setup();
    await provider.getModels();
    const anthropic = { id: 'anthropic' } as Provider;
    const providers = [anthropic, provider];
    const registry = {
      get: (id: string) => providers.find((candidate) => candidate.id === id),
      getAll: () => providers,
    };

    expect(resolveQueryProvider(registry, MESSAGES, undefined)).toBe(anthropic);
    expect(resolveQueryProvider(registry, MESSAGES, 'command-code')).toBe(provider);
    expect(resolveQueryProvider(registry, CHAT, undefined)).toBe(provider);
  });

  test('refuses a chat model whose bridge has not started', () => {
    expect(() => setup().provider.buildSdkConfig(CHAT)).toThrow('bridge not started');
  });

  test('stops its bridges when the key changes', async () => {
    const { provider, stopped } = setup();
    await provider.ensureBridgeStarted(CHAT);

    provider.setCredentials({ type: 'api_key', apiKey: 'another-key' });

    expect(stopped).toEqual([41_001]);
    expect(() => provider.buildSdkConfig(CHAT)).toThrow('bridge not started');
  });

  test('owns only the models on its list', async () => {
    const { provider } = setup();
    await provider.getModels();

    expect(provider.ownsModel(CHAT)).toBe(true);
    expect(provider.ownsModel('responses-only')).toBe(false);
    expect(provider.ownsModel('toString')).toBe(false);
  });

  test('reads COMMAND_CODE_API_KEY before the saved key and names it when missing', async () => {
    const provider = new CommandCodeProvider({ COMMAND_CODE_API_KEY: 'env-key' });
    provider.setCredentials({ type: 'api_key', apiKey: KEY });

    expect(provider.getApiKey()).toBe('env-key');
    expect((await new CommandCodeProvider({}).getAuthStatus()).error).toContain(
      'COMMAND_CODE_API_KEY'
    );
  });
});
