import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CustomEndpointConfig } from '@hyperneo/shared';
import { CustomEndpointProvider } from '../../../../src/lib/providers/custom-endpoint-provider.ts';
import { ProviderRegistry } from '../../../../src/lib/providers/registry.ts';

const models = { data: [{ id: 'one' }] };
const cases = [
  ['anthropic', 'https://api.anthropic.com/v1/models', models],
  ['glm', 'https://open.bigmodel.cn/api/paas/v4/models', models],
  ['minimax', 'https://api.minimax.io/v1/models', models],
  ['kimi', 'https://api.kimi.com/coding/v1/usages', { usage: {} }, 'china'],
  [
    'kimi',
    'https://api.moonshot.ai/v1/users/me/balance',
    { data: { available_balance: 0 } },
    'global',
  ],
  ['deepseek', 'https://api.deepseek.com/user/balance', { is_available: false }],
  ['openrouter', 'https://openrouter.ai/api/v1/key', { data: { limit: null } }],
  ['opencode', 'https://opencode.ai/inference/go/v1/usage', { usage: { rolling: {} } }],
  ['command-code', 'https://api.commandcode.ai/v1/billing/credits', { credits: {} }],
  ['ollama-cloud', 'https://ollama.com/api/me', { name: 'example' }],
] as const;

afterEach(() => vi.unstubAllGlobals());

describe('ProviderRegistry.checkKey', () => {
  for (const [providerId, url, body, region] of cases) {
    it(`checks each typed ${providerId} ${region ?? ''} key without registration or cached results`, async () => {
      const registry = new ProviderRegistry();
      const sent: Request[] = [];
      const replies = [
        Response.json(body),
        new Response(null, { status: 401 }),
        new Response(null, { status: 403 }),
        new Response(null, { status: 429 }),
        Response.json({ error: 'invalid' }),
        new Response('bad gateway'),
      ];
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
        sent.push(new Request(input, init));
        return replies.shift();
      });
      for (const expected of ['accepted', 'refused', 'refused', 'unknown', 'unknown', 'unknown']) {
        const apiKey = `candidate-${sent.length}`;
        const result = await registry.checkKey({ providerId, apiKey, region });
        expect(result).toBe(expected);
        const request = sent.at(-1)!;
        expect(request.url).toBe(url);
        expect(request.method).toBe(providerId === 'ollama-cloud' ? 'POST' : 'GET');
        expect(request.redirect).toBe('error');
        expect(request.cache).toBe('no-store');
        if (providerId === 'anthropic') {
          expect(request.headers.get('x-api-key')).toBe(apiKey);
          expect(request.headers.get('anthropic-version')).toBe('2023-06-01');
          expect(request.headers.has('authorization')).toBe(false);
        } else {
          expect(request.headers.get('authorization')).toBe(`Bearer ${apiKey}`);
        }
      }
      expect(sent).toHaveLength(6);
      expect(registry.getAll()).toEqual([]);
    });
  }

  it('bounds the request and keeps transport failures private', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
      signal = options.signal ?? undefined;
      throw new DOMException('private details', 'TimeoutError');
    });
    expect(await new ProviderRegistry().checkKey({ providerId: 'anthropic', apiKey: 'new' })).toBe(
      'unknown'
    );
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('never sends blank keys or keys for unsupported destinations', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const registry = new ProviderRegistry();
    expect(await registry.checkKey({ providerId: 'anthropic', apiKey: ' ' })).toBe('unknown');
    expect(await registry.checkKey({ providerId: 'custom:example', apiKey: 'new' })).toBe(
      'unknown'
    );
    expect(request).not.toHaveBeenCalled();
  });
});

describe('Custom endpoint key check', () => {
  const config: CustomEndpointConfig = {
    id: 'proof',
    name: 'Proof Endpoint',
    type: 'anthropic-messages',
    baseUrl: 'https://custom.example.test/v1',
    apiKey: 'stored-key',
    headers: { 'X-Tenant': 'proof' },
    models: [
      {
        id: 'proof-model',
        capabilities: { toolUse: false, vision: false, maxContextTokens: 32_000 },
      },
    ],
    defaultModelId: 'proof-model',
  };

  it('returns unknown when configured authentication could mask the candidate', async () => {
    const registry = new ProviderRegistry();
    const provider = new CustomEndpointProvider({
      ...config,
      headers: { 'X-API-Key': 'stored-key' },
    });
    registry.register(provider);
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    expect(await registry.checkKey({ providerId: provider.id, apiKey: 'candidate' })).toBe(
      'unknown'
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('withholds the typed key from a public model list', async () => {
    const registry = new ProviderRegistry();
    const provider = new CustomEndpointProvider(config);
    registry.register(provider);
    const request = vi.fn(async () => Response.json(models));
    vi.stubGlobal('fetch', request);
    expect(await registry.checkKey({ providerId: provider.id, apiKey: 'candidate' })).toBe(
      'unknown'
    );
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'https://custom.example.test/v1/models',
      expect.objectContaining({
        headers: { 'x-tenant': 'proof', 'anthropic-version': '2023-06-01' },
      })
    );
  });
});
