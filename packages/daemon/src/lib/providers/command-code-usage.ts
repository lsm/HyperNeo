import type { UsageBalance, UsageWindow } from '@hyperneo/shared/provider';
import { z } from 'zod';

const WindowSchema = z
  .object({ used: z.number(), cap: z.number().positive(), resetAt: z.number().nullish() })
  .nullish();
const BillingSchema = z.object({
  credits: z.object({
    monthlyCredits: z.number().optional(),
    purchasedCredits: z.number().optional(),
    freeCredits: z.number().optional(),
  }),
  windowLimits: z
    .discriminatedUnion('limited', [
      z.object({ limited: z.literal(false) }),
      z.object({ limited: z.literal(true), fiveHour: WindowSchema, weekly: WindowSchema }),
    ])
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

function balance(label: string, amounts: readonly (number | undefined)[]): UsageBalance[] {
  const known = amounts.filter((amount) => amount !== undefined);
  if (known.length !== amounts.length) return [];
  return [{ label, amount: known.reduce((sum, amount) => sum + amount, 0), currency: 'USD' }];
}

export function commandCodeUsage(payload: unknown): {
  windows: UsageWindow[];
  balances: UsageBalance[];
} {
  const parsed = BillingSchema.safeParse(payload);
  if (!parsed.success) throw new Error('Command Code usage response was malformed.');
  const { credits, windowLimits } = parsed.data;
  const windows = WINDOWS.flatMap(([key, label]) => {
    const window = windowLimits?.limited ? windowLimits[key] : null;
    if (!window) return [];
    return [{ label, used: window.used, limit: window.cap, resetAt: resetTime(window.resetAt) }];
  });
  const balances = [
    ...balance('Plan credits', [credits.monthlyCredits]),
    ...balance('Extra credits', [credits.purchasedCredits, credits.freeCredits]),
  ];
  if (windows.length === 0 && windowLimits?.limited) {
    throw new Error('Command Code usage response was limited but named no window.');
  }
  if (windows.length === 0 && balances.length === 0) {
    throw new Error('Command Code usage response had no known credits.');
  }
  return { windows, balances };
}
