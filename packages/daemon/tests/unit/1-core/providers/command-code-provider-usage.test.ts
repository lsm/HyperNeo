import { describe, expect, test } from 'bun:test';
import { CommandCodeProvider } from '../../../../src/lib/providers/command-code-provider.ts';

const credential = 'synthetic-usage-key';
const credits = { monthlyCredits: 12.5, purchasedCredits: 5, freeCredits: 1 };
const windowLimits = {
  limited: true,
  fiveHour: { used: 4, cap: 20, exceeded: false, resetAt: 1797706800000 },
  weekly: { used: 50, cap: 50, exceeded: true, resetAt: 0 },
};

function providerWith(respond: (url: string) => Response) {
  const requests: [string, string | null][] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    requests.push([String(input), new Headers(init?.headers).get('Authorization')]);
    return respond(String(input));
  }) as unknown as typeof fetch;
  const provider = new CommandCodeProvider({}, fetchImpl);
  provider.setCredentials({ type: 'api_key', apiKey: credential });
  return { provider, requests };
}

describe('CommandCodeProvider.getUsage', () => {
  test('reads both plan windows and the credits left', async () => {
    const { provider, requests } = providerWith(() => Response.json({ credits, windowLimits }));

    expect(await provider.getUsage()).toEqual({
      supported: true,
      provider: 'command-code',
      windows: [
        { label: '5 hours', used: 4, limit: 20, resetAt: '2026-12-19T19:00:00.000Z' },
        { label: '7 days', used: 50, limit: 50, resetAt: null },
      ],
      balances: [
        { label: 'Plan credits', amount: 12.5, currency: 'USD' },
        { label: 'Extra credits', amount: 6, currency: 'USD', extra: true },
      ],
    });
    expect(requests).toEqual([
      ['https://api.commandcode.ai/v1/billing/credits', `Bearer ${credential}`],
      ['https://api.commandcode.ai/v1/billing/subscriptions', `Bearer ${credential}`],
    ]);
  });

  const billing = (subscription: Response, planId?: string) => (url: string) =>
    url.endsWith('/subscriptions')
      ? subscription
      : Response.json({ credits: { monthlyCredits: 30, planId } });

  test('shows the month as the plan credits used, until the period ends', async () => {
    const { provider } = providerWith(
      billing(
        Response.json({
          data: {
            planId: 'individual_max_monthly',
            status: 'active',
            currentPeriodEnd: '2027-01-03T00:00:00.000Z',
          },
        })
      )
    );

    expect(await provider.getUsage()).toMatchObject({
      windows: [{ label: 'Monthly', used: 120, limit: 150, resetAt: '2027-01-03T00:00:00.000Z' }],
      balances: [{ label: 'Plan credits', amount: 30 }],
    });
  });

  test.each([
    ['the subscription cannot be read', new Response('', { status: 500 }), 'individual-pro-v1', 80],
    [
      'the subscription is not active',
      Response.json({ data: { planId: 'individual-ultra', status: 'canceled' } }),
      'individual-pro-v1',
      80,
    ],
  ])(
    'falls back to the plan on the credits when %s',
    async (_name, subscription, planId, total) => {
      const { provider } = providerWith(billing(subscription.clone(), planId));

      expect(await provider.getUsage()).toMatchObject({
        windows: [{ label: 'Monthly', used: total - 30, limit: total, resetAt: null }],
      });
    }
  );

  test('keeps extra credits out of the month and shows them as a balance', async () => {
    const { provider } = providerWith((url) =>
      url.endsWith('/subscriptions')
        ? new Response('', { status: 500 })
        : Response.json({
            credits: {
              monthlyCredits: 0,
              purchasedCredits: 20,
              freeCredits: 5,
              planId: 'individual-pro',
            },
          })
    );

    expect(await provider.getUsage()).toMatchObject({
      windows: [{ label: 'Monthly', used: 30, limit: 30 }],
      balances: [
        { label: 'Plan credits', amount: 0 },
        { label: 'Extra credits', amount: 25 },
      ],
    });
  });

  test('counts extra credits in the month once the owner allows it', async () => {
    const { provider } = providerWith((url) =>
      url.endsWith('/subscriptions')
        ? new Response('', { status: 500 })
        : Response.json({
            credits: {
              monthlyCredits: 0,
              purchasedCredits: 20,
              freeCredits: 5,
              planId: 'individual-pro',
            },
          })
    );
    provider.setUseExtraCredits(true);

    expect(await provider.getUsage()).toMatchObject({
      windows: [{ label: 'Monthly', used: 30, limit: 55 }],
    });
  });

  test.each(['enterprise-x', 'individual-goatmeal'])(
    'shows no month for a plan it does not know: %s',
    async (planId) => {
      const { provider } = providerWith(billing(new Response('', { status: 404 }), planId));

      expect(await provider.getUsage()).toMatchObject({ windows: [] });
    }
  );

  test('refuses usage read with a key that has been replaced since', async () => {
    const { provider } = providerWith(() => {
      provider.setCredentials({ type: 'api_key', apiKey: 'synthetic-next-key' });
      return Response.json({ credits, windowLimits });
    });
    const before = (await provider.getAuthStatus()).credentialVersion;

    await expect(provider.getUsage()).rejects.toThrow('key changed');
    expect((await provider.getAuthStatus()).credentialVersion).not.toBe(before);
  });

  test.each([null, { limited: false, fiveHour: { used: 0, cap: 0, resetAt: 'none' } }])(
    'shows no windows on an account without them',
    async (limits) => {
      const { provider } = providerWith(() => Response.json({ credits, windowLimits: limits }));

      expect(await provider.getUsage()).toMatchObject({ supported: true, windows: [] });
    }
  );

  test.each([{}, { purchasedCredits: 5 }, { freeCredits: 1 }])(
    'omits extra credits unless both amounts are known',
    async (partial) => {
      const { provider } = providerWith(() =>
        Response.json({ credits: { monthlyCredits: 3, ...partial } })
      );

      expect(await provider.getUsage()).toEqual({
        supported: true,
        provider: 'command-code',
        windows: [],
        balances: [{ label: 'Plan credits', amount: 3, currency: 'USD' }],
      });
    }
  );

  test('keeps the windows when the reply names no known credit', async () => {
    const { provider } = providerWith(() => Response.json({ credits: {}, windowLimits }));

    expect(await provider.getUsage()).toMatchObject({
      windows: [{ label: '5 hours' }, { label: '7 days' }],
      balances: [],
    });
  });

  test('keeps the weekly window without credits or a usable five-hour cap', async () => {
    const { provider } = providerWith(() =>
      Response.json({ windowLimits: { ...windowLimits, fiveHour: { used: 0, cap: 0 } } })
    );

    expect(await provider.getUsage()).toMatchObject({
      windows: [{ label: '7 days', used: 50, limit: 50, resetAt: null }],
      balances: [],
    });
  });

  test('keeps credits when a limited account has no windows', async () => {
    const { provider } = providerWith(() =>
      Response.json({ credits: { monthlyCredits: 3 }, windowLimits: { limited: true } })
    );

    expect(await provider.getUsage()).toMatchObject({
      windows: [],
      balances: [{ label: 'Plan credits', amount: 3, currency: 'USD' }],
    });
  });

  test.each([{ credits: {} }, { windowLimits: { limited: true, weekly: { used: 0, cap: 0 } } }])(
    'throws when no balance or window is usable',
    async (body) => {
      const { provider } = providerWith(() => Response.json(body));

      await expect(provider.getUsage()).rejects.toThrow('no usable balances or windows');
    }
  );

  test('throws on a malformed body and without a key', async () => {
    await expect(providerWith(() => Response.json(null)).provider.getUsage()).rejects.toThrow(
      'malformed'
    );
    await expect(new CommandCodeProvider({}).getUsage()).rejects.toThrow('not configured');
  });
});
