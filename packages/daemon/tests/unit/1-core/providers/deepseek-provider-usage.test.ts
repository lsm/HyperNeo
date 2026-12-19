import { describe, expect, test } from 'bun:test';
import { DeepSeekProvider } from '../../../../src/lib/providers/deepseek-provider.ts';

const credential = 'synthetic-usage-key';

function providerWith(replies: Record<string, () => Response>) {
  const requests: [string, string | null][] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push([url, new Headers(init?.headers).get('Authorization')]);
    return replies[url]?.() ?? new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  const provider = new DeepSeekProvider({}, fetchImpl);
  provider.setCredentials({ type: 'api_key', apiKey: credential });
  return { provider, requests };
}

const URL = 'https://api.deepseek.com/user/balance';
const reply = (body: unknown) => providerWith({ [URL]: () => Response.json(body) });

describe('DeepSeekProvider.getUsage', () => {
  test('reads the balance in each currency', async () => {
    const { provider, requests } = reply({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '110.50', granted_balance: '10.00' },
        { currency: 'USD', total_balance: '0.00', granted_balance: '0.00' },
      ],
    });

    expect(await provider.getUsage()).toEqual({
      supported: true,
      provider: 'deepseek',
      windows: [],
      balances: [
        { label: 'Balance', amount: 110.5, currency: 'CNY' },
        { label: 'Balance', amount: 0, currency: 'USD' },
      ],
    });
    expect(requests).toEqual([[URL, `Bearer ${credential}`]]);
  });

  test.each([{}, { balance_infos: [{ currency: 'CNY', total_balance: 'a lot' }] }])(
    'throws on a malformed body %j',
    async (body) => {
      await expect(reply(body).provider.getUsage()).rejects.toThrow('malformed');
    }
  );

  test('throws without a key', async () => {
    await expect(new DeepSeekProvider({}).getUsage()).rejects.toThrow('not configured');
  });
});
