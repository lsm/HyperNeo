import type { ProviderAuthStatus } from '@hyperneo/shared/provider';
import type { ListedProvider } from '../../lib/api-helpers.ts';

export interface EnrichedProvider extends ListedProvider {
  authStatus?: ProviderAuthStatus;
}

export interface ProviderStatus {
  tone: 'success' | 'warning' | 'danger' | 'neutral';
  text: string;
}

function connectedText(provider: EnrichedProvider): string {
  const auth = provider.authStatus;
  const method = provider.authType === 'none' ? 'none' : (auth?.method ?? provider.authType);
  if (provider.kind === 'custom_endpoint' && provider.baseUrl) return provider.baseUrl;
  if (auth?.credentialSource === 'inherited') {
    return method === 'oauth'
      ? 'Using your Claude Code sign-in'
      : 'Using a key from the environment';
  }
  if (method === 'oauth') {
    return auth?.user?.email ? `Signed in as ${auth.user.email}` : 'Signed in';
  }
  return method === 'api_key' ? 'Connected with an API key' : 'No sign-in needed';
}

export function providerStatus(provider: EnrichedProvider): ProviderStatus {
  const auth = provider.authStatus;
  if (provider.state === 'off') return { tone: 'neutral', text: 'Off' };
  if (auth?.error && auth.errorKind) return { tone: 'danger', text: auth.error };
  if (auth?.needsRefresh) return { tone: 'warning', text: 'Sign-in needs a refresh' };
  if (
    provider.state === 'needs_sign_in' ||
    (provider.state === 'unreachable' &&
      provider.healthStatus === 'unhealthy' &&
      provider.authType !== 'none' &&
      !provider.available &&
      !auth?.isAuthenticated)
  ) {
    return {
      tone: 'warning',
      text: provider.authType === 'oauth' ? 'Not signed in' : 'Needs an API key',
    };
  }
  if (provider.state === 'refused') {
    return { tone: 'danger', text: auth?.error ?? 'Needs an API key' };
  }
  if (provider.state === 'unreachable') {
    if (provider.authType === 'none' && !provider.available) {
      return { tone: 'danger', text: 'Not reachable' };
    }
    return { tone: 'danger', text: 'Last connection check failed' };
  }
  return {
    tone: provider.healthStatus === 'healthy' ? 'success' : 'neutral',
    text: connectedText(provider),
  };
}

export function orderProviders(providers: readonly EnrichedProvider[]): EnrichedProvider[] {
  return [...providers].sort((a, b) => Number(b.isEnabled) - Number(a.isEnabled));
}
