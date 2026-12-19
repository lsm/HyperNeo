import { describe, expect, mock, test } from 'bun:test';
import { OpencodeProvider } from '../../../../src/lib/providers/opencode-provider.ts';

const credential = 'synthetic-opencode-key';

function providerWith(respond: () => Response | Promise<Response>) {
  const requests: { url: string; authorization: string | null; signal: boolean }[] = [];
  const fetchImpl = mock(async (input: unknown, init?: RequestInit) => {
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('Authorization'),
      signal: init?.signal instanceof AbortSignal,
    });
    return respond();
  }) as unknown as typeof fetch;
  const provider = new OpencodeProvider({}, fetchImpl);
  provider.setCredentials({ type: 'api_key', apiKey: credential });
  return { provider, requests };
}

const meters = {
  usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
    weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 50, resetsAt: 'soon' },
  },
};

describe('OpencodeProvider.getUsage', () => {
  test('reads the Go meters as 5-hour, 7-day and monthly windows', async () => {
    const { provider, requests } = providerWith(() => Response.json(meters));

    const result = await provider.getUsage();

    expect(requests).toEqual([
      {
        url: 'https://opencode.ai/inference/go/v1/usage',
        authorization: `Bearer ${credential}`,
        signal: true,
      },
    ]);
    expect(result).toEqual({
      supported: true,
      provider: 'opencode',
      windows: [
        { label: '5 hours', used: 30, limit: 100, resetAt: '2026-11-21T15:00:00.000Z' },
        { label: '7 days', used: 100, limit: 100, resetAt: '2026-11-23T00:00:00.000Z' },
        { label: 'Monthly', used: 50, limit: 100, resetAt: null },
      ],
    });
  });

  test('reports a key that Go does not cover as not supported', async () => {
    const { provider } = providerWith(() => new Response('no Go plan', { status: 403 }));

    expect(await provider.getUsage()).toEqual({
      supported: false,
      provider: 'opencode',
      reason: 'not_supported',
    });
  });

  test.each([
    ['a rejected key', () => new Response(credential, { status: 401 }), 'failed with status 401'],
    ['a body that is not JSON', () => new Response(credential), 'was malformed'],
    ['missing meters', () => Response.json({ usage: {} }), 'was malformed'],
    ['a network error', () => Promise.reject(new Error(credential)), 'usage request failed'],
  ])('throws without the credential on %s', async (_name, respond, message) => {
    const error = await providerWith(respond)
      .provider.getUsage()
      .then(
        () => null,
        (err: Error) => err
      );

    expect(error?.message).toContain(message);
    expect(error?.message).not.toContain(credential);
  });

  test('throws when no key is configured', async () => {
    await expect(new OpencodeProvider({}).getUsage()).rejects.toThrow('not configured');
  });
});
