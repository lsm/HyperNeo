import { describe, expect, test } from 'bun:test';
import { GlmProvider } from '../../../../src/lib/providers/glm-provider.ts';

const credential = 'synthetic-usage-key';

function providerWith(replies: Record<string, () => Response>) {
  const requests: [string, string | null][] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push([url, new Headers(init?.headers).get('Authorization')]);
    return replies[url]?.() ?? new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  const provider = new GlmProvider({}, fetchImpl);
  provider.setCredentials({ type: 'api_key', apiKey: credential });
  return { provider, requests };
}

const URL = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit';
const reply = (body: unknown) => providerWith({ [URL]: () => Response.json(body) });

describe('GlmProvider.getUsage', () => {
  test('reads the token limits and leaves out the tool call limit', async () => {
    const { provider, requests } = reply({
      code: 200,
      success: true,
      data: {
        level: 'pro',
        limits: [
          {
            type: 'TOKENS_LIMIT',
            unit: 3,
            number: 5,
            percentage: 12,
            nextResetTime: 1797706800000,
          },
          { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 40 },
          { type: 'TOKENS_LIMIT', unit: 9, number: 2, percentage: 1 },
          { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 99 },
        ],
      },
    });

    expect(await provider.getUsage()).toEqual({
      supported: true,
      provider: 'glm',
      windows: [
        { label: '5 hours', used: 12, limit: 100, resetAt: '2026-12-19T19:00:00.000Z' },
        { label: '7 days', used: 40, limit: 100, resetAt: null },
        { label: 'Token limit', used: 1, limit: 100, resetAt: null },
      ],
    });
    expect(requests).toEqual([[URL, credential]]);
  });

  test('throws on a refusal sent with status 200', async () => {
    await expect(
      reply({ code: 1001, success: false, msg: credential }).provider.getUsage()
    ).rejects.toThrow(/^Z\.ai usage request failed with code 1001\.$/);
  });

  test.each([[], [{ type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 99 }]])(
    'throws when the reply has no token limit',
    async (...limits) => {
      await expect(reply({ success: true, data: { limits } }).provider.getUsage()).rejects.toThrow(
        'had no token limits'
      );
    }
  );

  test('refuses usage read with a key that has been replaced since', async () => {
    const { provider } = providerWith({
      [URL]: () => {
        provider.setCredentials({ type: 'api_key', apiKey: 'synthetic-next-key' });
        return Response.json({
          success: true,
          data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 12 }] },
        });
      },
    });
    const before = (await provider.getAuthStatus()).credentialVersion;

    await expect(provider.getUsage()).rejects.toThrow('key changed');
    expect((await provider.getAuthStatus()).credentialVersion).not.toBe(before);
  });

  test('tells a refused request from an empty reply', async () => {
    const refused = providerWith({ [URL]: () => new Response('', { status: 403 }) });
    expect(await refused.provider.getUsage()).toEqual({
      supported: false,
      provider: 'glm',
      reason: 'not_supported',
    });
    await expect(reply(null).provider.getUsage()).rejects.toThrow('malformed');
  });

  test('throws on a malformed body and without a key', async () => {
    await expect(reply({ success: true }).provider.getUsage()).rejects.toThrow('malformed');
    await expect(new GlmProvider({}).getUsage()).rejects.toThrow('not configured');
  });
});
