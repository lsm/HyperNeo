import { describe, expect, test } from 'bun:test';
import { OpenRouterProvider } from '../../../../src/lib/providers/openrouter-provider.ts';

const credential = 'synthetic-usage-key';

function providerWith(replies: Record<string, () => Response>) {
  const requests: [string, string | null][] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push([url, new Headers(init?.headers).get('Authorization')]);
    return replies[url]?.() ?? new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  const provider = new OpenRouterProvider({}, fetchImpl);
  provider.setCredentials({ type: 'api_key', apiKey: credential });
  return { provider, requests };
}

const KEY = 'https://openrouter.ai/api/v1/key';
const CREDITS = 'https://openrouter.ai/api/v1/credits';
const unlimited = { limit: null, limit_remaining: null, limit_reset: null, budgets: [] };
const credits = () => Response.json({ data: { total_credits: 25, total_usage: 10.5 } });
const reply = (key: object, balance: () => Response = credits) =>
  providerWith({ [KEY]: () => Response.json({ data: key }), [CREDITS]: balance });

describe('OpenRouterProvider.getUsage', () => {
  test('reads every budget that can stop the key, and the credits left', async () => {
    const { provider, requests } = reply({
      limit: 50,
      limit_remaining: 20,
      limit_reset: 'monthly',
      budgets: [
        {
          scope: 'workspace',
          limit_usd: 200,
          spend_usd: 80,
          reset_interval: 'weekly',
          resets_at: '2026-12-21T00:00:00.000Z',
        },
        {
          scope: 'key_limit',
          limit_usd: 50,
          spend_usd: 30,
          reset_interval: 'monthly',
          resets_at: '2027-01-01T00:00:00.000Z',
        },
      ],
    });

    expect(await provider.getUsage()).toEqual({
      supported: true,
      provider: 'openrouter',
      windows: [
        {
          label: 'Weekly workspace budget',
          used: 80,
          limit: 200,
          resetAt: '2026-12-21T00:00:00.000Z',
        },
        { label: 'Monthly key limit', used: 30, limit: 50, resetAt: '2027-01-01T00:00:00.000Z' },
      ],
      balances: [{ label: 'Credits', amount: 14.5, currency: 'USD' }],
    });
    expect(requests).toEqual([
      [KEY, `Bearer ${credential}`],
      [CREDITS, `Bearer ${credential}`],
    ]);
  });

  test('reads the key limit when no budget repeats it', async () => {
    const { provider } = reply({ ...unlimited, limit: 10, limit_remaining: 4 });

    expect(await provider.getUsage()).toMatchObject({
      windows: [{ label: 'Total key limit', used: 6, limit: 10, resetAt: null }],
    });
  });

  test('leaves the balance out when the key may not read it', async () => {
    const { provider } = reply(unlimited, () => new Response('', { status: 403 }));

    expect(await provider.getUsage()).toEqual({
      supported: true,
      provider: 'openrouter',
      windows: [],
      balances: [],
    });
  });

  test('throws on malformed bodies and without a key', async () => {
    await expect(reply({}).provider.getUsage()).rejects.toThrow('usage response was malformed');
    await expect(reply(unlimited, () => Response.json({})).provider.getUsage()).rejects.toThrow(
      'balance response was malformed'
    );
    await expect(new OpenRouterProvider({}).getUsage()).rejects.toThrow('not configured');
  });
});
