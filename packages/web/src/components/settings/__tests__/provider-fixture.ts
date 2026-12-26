import type { EnrichedProvider } from '../provider-status.ts';

export function providerFixture(overrides: Partial<EnrichedProvider> = {}): EnrichedProvider {
  return {
    id: 'p1',
    providerId: 'kimi',
    displayName: 'Kimi',
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: false,
    sortOrder: 0,
    healthStatus: 'unknown',
    createdAt: 0,
    updatedAt: 0,
    available: true,
    state: 'ready',
    ...overrides,
  };
}
