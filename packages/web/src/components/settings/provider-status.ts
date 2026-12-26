import type { ProviderAuthStatus } from '@hyperneo/shared/provider';
import type { ListedProvider } from '../../lib/api-helpers.ts';
import { english, locale, t } from '../../lib/i18n/index.ts';

export interface EnrichedProvider extends ListedProvider {
  authStatus?: ProviderAuthStatus;
}

export interface ProviderStatus {
  tone: 'success' | 'warning' | 'danger' | 'neutral';
  text: string;
}

function connectedText(provider: EnrichedProvider, text: typeof t): string {
  const auth = provider.authStatus;
  const method = provider.authType === 'none' ? 'none' : (auth?.method ?? provider.authType);
  if (provider.kind === 'custom_endpoint' && provider.baseUrl) return provider.baseUrl;
  if (auth?.credentialSource === 'inherited') {
    return text(method === 'oauth' ? 'providers.inheritedSignIn' : 'providers.environmentKey');
  }
  if (method === 'oauth') {
    return auth?.user?.email
      ? text('providers.signedInAs', { email: auth.user.email })
      : text('providers.signedIn');
  }
  return text(method === 'api_key' ? 'providers.connectedWithKey' : 'providers.noSignIn');
}

export function providerStatus(provider: EnrichedProvider, inDrawer = false): ProviderStatus {
  const text = inDrawer ? t : english;
  const translatedDiagnostic = inDrawer && locale.value !== 'en';
  const auth = provider.authStatus;
  if (provider.state === 'off') return { tone: 'neutral', text: text('providers.off') };
  if (auth?.error && auth.errorKind)
    return {
      tone: 'danger',
      text: translatedDiagnostic ? text('providers.checkFailed') : auth.error,
    };
  if (auth?.needsRefresh) return { tone: 'warning', text: text('providers.refreshSignIn') };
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
      text: text(provider.authType === 'oauth' ? 'providers.notSignedIn' : 'providers.needsKey'),
    };
  }
  if (provider.state === 'refused') {
    return {
      tone: 'danger',
      text: translatedDiagnostic
        ? text('providers.refused')
        : (auth?.error ?? text('providers.needsKey')),
    };
  }
  if (provider.state === 'unreachable') {
    if (provider.authType === 'none' && !provider.available) {
      return {
        tone: 'danger',
        text: translatedDiagnostic ? text('providers.unreachable') : 'Not reachable',
      };
    }
    return { tone: 'danger', text: text('providers.checkFailed') };
  }
  return {
    tone: provider.healthStatus === 'healthy' ? 'success' : 'neutral',
    text: connectedText(provider, text),
  };
}

export function orderProviders(providers: readonly EnrichedProvider[]): EnrichedProvider[] {
  return [...providers].sort((a, b) => Number(b.isEnabled) - Number(a.isEnabled));
}
