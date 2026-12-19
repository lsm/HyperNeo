import { describe, expect, spyOn, test } from 'bun:test';
import { AnthropicToCopilotBridgeProvider } from '../../../../../src/lib/providers/anthropic-copilot/provider.ts';

const snapshot = (values: Record<string, unknown> = {}) => ({
  isUnlimitedEntitlement: false,
  entitlementRequests: 300,
  usedRequests: 120,
  usageAllowedWithExhaustedQuota: false,
  remainingPercentage: 60,
  overage: 0,
  overageAllowedWithExhaustedQuota: false,
  resetDate: '2027-01-01',
  ...values,
});

function providerWith(getQuota: () => Promise<unknown>, token = 'gho_synthetic') {
  const provider = new AnthropicToCopilotBridgeProvider('/tmp', { COPILOT_GITHUB_TOKEN: token });
  spyOn(provider, 'ensureServerStarted').mockResolvedValue('http://127.0.0.1:9999' as never);
  const internals = provider as unknown as Record<string, unknown>;
  internals['clientCache'] = { rpc: { account: { getQuota } } };
  internals['clientCredentialsVersion'] = internals['credentialsVersion'];
  return provider;
}

describe('AnthropicToCopilotBridgeProvider.getUsage', () => {
  test('reads limited premium and chat quotas and leaves out code completions', async () => {
    const provider = providerWith(async () => ({
      quotaSnapshots: {
        completions: snapshot({ usedRequests: 1999, entitlementRequests: 2000 }),
        chat: snapshot({ usedRequests: 10, entitlementRequests: 50, resetDate: undefined }),
        premium_interactions: snapshot(),
      },
    }));

    expect(await provider.getUsage()).toEqual({
      supported: true,
      provider: 'anthropic-copilot',
      windows: [
        {
          label: 'Monthly premium requests',
          used: 120,
          limit: 300,
          resetAt: '2027-01-01T00:00:00.000Z',
        },
        { label: 'Monthly chat requests', used: 10, limit: 50, resetAt: null },
      ],
    });
  });

  test('leaves out quotas without a limit', async () => {
    const provider = providerWith(async () => ({
      quotaSnapshots: {
        chat: snapshot({ isUnlimitedEntitlement: true, entitlementRequests: -1 }),
        premium_interactions: snapshot({ entitlementRequests: 0 }),
      },
    }));

    expect(await provider.getUsage()).toMatchObject({ supported: true, windows: [] });
  });

  test('hides the SDK error text', async () => {
    const provider = providerWith(() => Promise.reject(new Error('gho_synthetic refused')));

    await expect(provider.getUsage()).rejects.toThrow(/^GitHub Copilot quota request failed\.$/);
  });

  test('discards a quota read for an account that was replaced meanwhile', async () => {
    const provider: AnthropicToCopilotBridgeProvider = providerWith(async () => {
      (provider as unknown as { credentialsVersion: number }).credentialsVersion++;
      return { quotaSnapshots: { premium_interactions: snapshot() } };
    });

    await expect(provider.getUsage()).rejects.toThrow('credentials changed');
  });

  test('refuses a token Copilot does not accept', async () => {
    const provider = providerWith(async () => ({ quotaSnapshots: {} }), 'ghp_synthetic');

    await expect(provider.getUsage()).rejects.toThrow('not authenticated');
  });
});
