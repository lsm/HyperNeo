import { describe, expect, it } from 'vitest';
import { type EnrichedProvider, orderProviders, providerStatus } from '../provider-status.ts';

function provider(overrides: Partial<EnrichedProvider> = {}): EnrichedProvider {
  return {
    id: '1',
    providerId: 'kimi',
    displayName: 'Kimi',
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: false,
    sortOrder: 0,
    healthStatus: 'healthy',
    createdAt: 0,
    updatedAt: 0,
    available: true,
    state: 'ready',
    ...overrides,
  };
}

const auth = (overrides: Partial<NonNullable<EnrichedProvider['authStatus']>>) => ({
  id: 'kimi',
  displayName: 'Kimi',
  isAuthenticated: true,
  ...overrides,
});

describe('providerStatus', () => {
  it.each<[string, Partial<EnrichedProvider>, string, string]>([
    ['a working key', {}, 'success', 'Connected with an API key'],
    ['a key not checked yet', { healthStatus: 'unknown' }, 'neutral', 'Connected with an API key'],
    [
      'a failed check',
      { state: 'unreachable', healthStatus: 'unhealthy' },
      'danger',
      'Last connection check failed',
    ],
    ['a missing key', { state: 'needs_sign_in', available: false }, 'warning', 'Needs an API key'],
    [
      'a missing sign-in',
      { state: 'needs_sign_in', available: false, authType: 'oauth' },
      'warning',
      'Not signed in',
    ],
    ['a provider without sign-in', { authType: 'none' }, 'success', 'No sign-in needed'],
    [
      'a local server that reports itself as using a key',
      { authType: 'none', authStatus: auth({ method: 'api_key' }) },
      'success',
      'No sign-in needed',
    ],
    [
      'a local server that is stopped',
      {
        state: 'unreachable',
        authType: 'none',
        available: false,
        authStatus: auth({ method: 'api_key' }),
      },
      'danger',
      'Not reachable',
    ],
    [
      'a custom endpoint',
      { kind: 'custom_endpoint', authType: 'none', baseUrl: 'http://localhost:1234/v1' },
      'success',
      'http://localhost:1234/v1',
    ],
    [
      'a subscription account',
      { authStatus: auth({ method: 'oauth', user: { email: 'ada@example.test' } }) },
      'success',
      'Signed in as ada@example.test',
    ],
    [
      'a borrowed Claude Code sign-in',
      { authStatus: auth({ method: 'oauth', credentialSource: 'inherited' }) },
      'success',
      'Using your Claude Code sign-in',
    ],
    [
      'an environment key',
      { authStatus: auth({ method: 'api_key', credentialSource: 'inherited' }) },
      'success',
      'Using a key from the environment',
    ],
    [
      'an ageing sign-in',
      { authStatus: auth({ method: 'oauth', needsRefresh: true }) },
      'warning',
      'Sign-in needs a refresh',
    ],
    [
      'a refused key',
      {
        state: 'refused',
        available: false,
        authStatus: auth({
          isAuthenticated: false,
          error: 'Kimi API key rejected (HTTP 401)',
          errorKind: 'credential',
        }),
      },
      'danger',
      'Kimi API key rejected (HTTP 401)',
    ],
    [
      'a setup hint for a missing key',
      {
        state: 'needs_sign_in',
        available: false,
        authStatus: auth({ isAuthenticated: false, error: 'Set KIMI_API_KEY' }),
      },
      'warning',
      'Needs an API key',
    ],
    [
      'a provider switched off',
      { state: 'off', isEnabled: false, available: false },
      'neutral',
      'Off',
    ],
    [
      'a refused key without a failure kind',
      {
        state: 'refused',
        available: false,
        authStatus: auth({ isAuthenticated: false, error: 'Key refused' }),
      },
      'danger',
      'Key refused',
    ],
    [
      'a refused sign-in',
      {
        state: 'needs_sign_in',
        available: false,
        authType: 'oauth',
        authStatus: auth({
          isAuthenticated: false,
          method: 'oauth',
          error: 'Claude sign-in rejected',
          errorKind: 'credential',
        }),
      },
      'danger',
      'Claude sign-in rejected',
    ],
    [
      'a transient failure',
      {
        state: 'unreachable',
        authStatus: auth({ error: 'Provider did not answer', errorKind: 'transient' }),
      },
      'danger',
      'Provider did not answer',
    ],
    [
      'a provider the daemon marks ready',
      {
        state: 'ready',
        available: false,
        authStatus: auth({ isAuthenticated: false }),
      },
      'success',
      'Connected with an API key',
    ],
  ])('describes %s', (_case, overrides, tone, text) => {
    expect(providerStatus(provider(overrides))).toEqual({ tone, text });
  });
});

describe('orderProviders', () => {
  it('puts switched-off providers last, keeping the rest in order', () => {
    const list = [
      provider({ id: 'off', isEnabled: false }),
      provider({ id: 'b' }),
      provider({ id: 'a' }),
    ];

    expect(orderProviders(list).map(({ id }) => id)).toEqual(['b', 'a', 'off']);
    expect(list[0].id).toBe('off');
  });
});
