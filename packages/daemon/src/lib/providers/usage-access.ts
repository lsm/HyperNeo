import type { Provider, UsageBalance } from '@hyperneo/shared/provider';
import type { Availability } from '@hyperneo/shared/usage-routing';
import { z } from 'zod';

export const UsageBalanceSchema: z.ZodType<UsageBalance> = z.object({
  label: z.string(),
  amount: z.number(),
  currency: z.string(),
  extra: z.boolean().optional(),
});

export type Access = {
  availability: Exclude<Availability, `driver ${string}`>;
  owner: Provider | undefined;
  account?: string;
  extraCredits?: boolean;
};

export async function readAccess(provider: Provider | undefined): Promise<Access> {
  if (!provider) return { availability: 'not configured', owner: provider };
  const status = await provider.getAuthStatus?.();
  const account =
    status?.credentialVersion?.toString() ??
    `${status?.method ?? ''}:${status?.user?.email ?? status?.user?.name ?? ''}`;
  const extraCredits = provider.usesExtraCredits?.();
  if (status && !status.isAuthenticated)
    return { availability: 'not signed in', owner: provider, account, extraCredits };
  return {
    availability: (await provider.isAvailable()) ? 'ready' : 'not configured',
    owner: provider,
    account,
    extraCredits,
  };
}
