import { describe, expect, test } from 'bun:test';
import type { Provider } from '@hyperneo/shared/provider';
import { AnthropicToCopilotBridgeProvider } from '../../../../src/lib/providers/anthropic-copilot/provider.ts';
import { DeepSeekProvider } from '../../../../src/lib/providers/deepseek-provider.ts';
import { KimiProvider } from '../../../../src/lib/providers/kimi-provider.ts';
import { OpencodeProvider } from '../../../../src/lib/providers/opencode-provider.ts';
import { OpenRouterProvider } from '../../../../src/lib/providers/openrouter-provider.ts';
import { readAccess } from '../../../../src/lib/providers/usage-access.ts';

const key = (name: string) => ({ type: 'api_key' as const, apiKey: `sk-or-synthetic-${name}` });

const providers: [string, (fetchImpl: typeof fetch) => Provider][] = [
  ['opencode', (fetchImpl) => new OpencodeProvider({}, fetchImpl)],
  ['openrouter', (fetchImpl) => new OpenRouterProvider({}, fetchImpl)],
  ['deepseek', (fetchImpl) => new DeepSeekProvider({}, fetchImpl)],
  ['kimi', (fetchImpl) => new KimiProvider({}, undefined, fetchImpl)],
];

async function expectAccountFollowsKey(provider: Provider) {
  provider.setCredentials?.(key('a'));
  const { account } = await readAccess(provider);

  provider.setCredentials?.(key('a'));
  expect((await readAccess(provider)).account).toBe(account);
  provider.setCredentials?.(key('b'));
  expect((await readAccess(provider)).account).not.toBe(account);
}

test('counts a new Copilot token as another account', async () => {
  await expectAccountFollowsKey(new AnthropicToCopilotBridgeProvider('/tmp', {}, '/tmp/none'));
});

describe.each(providers)('usage of %s after a key change', (_id, create) => {
  test('counts a new key as another account, and the same key as the same one', async () => {
    await expectAccountFollowsKey(create(fetch));
  });

  test('refuses usage read with the replaced key', async () => {
    const provider = create((async () => {
      provider.setCredentials?.(key('b'));
      return Response.json({});
    }) as unknown as typeof fetch);
    provider.setCredentials?.(key('a'));

    await expect(provider.getUsage?.()).rejects.toThrow('API key changed');
  });
});
