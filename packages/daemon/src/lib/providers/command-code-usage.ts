import type { UsageBalance, UsageWindow } from '@hyperneo/shared/provider';
import { z } from 'zod';

const WindowSchema = z
  .object({ used: z.number(), cap: z.number().positive(), resetAt: z.number().nullish() })
  .nullish();
const BillingSchema = z.object({
  credits: z.object({
    monthlyCredits: z.number().default(0),
    purchasedCredits: z.number().default(0),
    freeCredits: z.number().default(0),
  }),
  windowLimits: z
    .object({ limited: z.boolean(), fiveHour: WindowSchema, weekly: WindowSchema })
    .nullish(),
});

const WINDOWS = [
  ['fiveHour', '5 hours'],
  ['weekly', '7 days'],
] as const;

function resetTime(ms: number | null | undefined): string | null {
  const date = new Date(ms || Number.NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function commandCodeUsage(payload: unknown): {
  windows: UsageWindow[];
  balances: UsageBalance[];
} {
  const parsed = BillingSchema.safeParse(payload);
  if (!parsed.success) throw new Error('Command Code usage response was malformed.');
  const { credits, windowLimits } = parsed.data;
  return {
    windows: WINDOWS.flatMap(([key, label]) => {
      const window = windowLimits?.limited ? windowLimits[key] : null;
      if (!window) return [];
      return [{ label, used: window.used, limit: window.cap, resetAt: resetTime(window.resetAt) }];
    }),
    balances: [
      { label: 'Plan credits', amount: credits.monthlyCredits, currency: 'USD' },
      {
        label: 'Extra credits',
        amount: credits.purchasedCredits + credits.freeCredits,
        currency: 'USD',
      },
    ],
  };
}
