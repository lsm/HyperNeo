import type { Provider } from '@hyperneo/shared/provider';
import type { Availability } from '@hyperneo/shared/usage-routing';

export type Access = {
  availability: Exclude<Availability, `driver ${string}`>;
  owner: Provider | undefined;
  account?: string;
};

export async function readAccess(provider: Provider | undefined): Promise<Access> {
  if (!provider) return { availability: 'not configured', owner: provider };
  const status = await provider.getAuthStatus?.();
  const account =
    status?.credentialVersion?.toString() ??
    `${status?.method ?? ''}:${status?.user?.email ?? status?.user?.name ?? ''}`;
  if (status && !status.isAuthenticated)
    return { availability: 'not signed in', owner: provider, account };
  return {
    availability: (await provider.isAvailable()) ? 'ready' : 'not configured',
    owner: provider,
    account,
  };
}
