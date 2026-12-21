import type { UsageBalance, UsageWindow } from '@hyperneo/shared/provider';
import { z } from 'zod';

const CreditSchema = z.number().optional().catch(undefined);
const WindowSchema = z
  .object({ used: z.number(), cap: z.number().positive(), resetAt: z.number().nullish() })
  .optional()
  .catch(undefined);
const PLAN_CREDITS: Record<string, number> = {
  'individual-go': 10,
  'individual-go-v1': 10,
  'individual-goat': 70,
  'individual-pro': 30,
  'individual-pro-v1': 80,
  'individual-provider': 15,
  'individual-max': 150,
  'individual-ultra': 300,
  'teams-pro': 40,
};
const PLANS = Object.keys(PLAN_CREDITS).sort((a, b) => b.length - a.length);

const SubscriptionSchema = z
  .object({
    data: z.object({
      planId: z.string(),
      status: z.string(),
      currentPeriodEnd: z.union([z.string(), z.number()]).nullish(),
    }),
  })
  .transform(({ data }) => data)
  .nullable()
  .catch(null);

const BillingSchema = z.object({
  credits: z
    .object({
      planId: z.string().nullish().catch(undefined),
      monthlyCredits: CreditSchema,
      purchasedCredits: CreditSchema,
      freeCredits: CreditSchema,
    })
    .optional()
    .catch(undefined),
  windowLimits: z
    .object({ limited: z.literal(true), fiveHour: WindowSchema, weekly: WindowSchema })
    .optional()
    .catch(undefined),
});

const WINDOWS = [
  ['fiveHour', '5 hours'],
  ['weekly', '7 days'],
] as const;

function resetTime(at: number | string | null | undefined): string | null {
  const date = new Date(at || Number.NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function balance(label: string, amounts: readonly (number | undefined)[]): UsageBalance[] {
  const known = amounts.filter((amount) => amount !== undefined);
  if (known.length !== amounts.length) return [];
  return [{ label, amount: known.reduce((sum, amount) => sum + amount, 0), currency: 'USD' }];
}

function planCredits(planId: string | null | undefined): number | undefined {
  const plan = planId?.toLowerCase().replace(/_/g, '-');
  const known = plan && PLANS.find((name) => plan === name || plan.startsWith(`${name}-`));
  return known ? PLAN_CREDITS[known] : undefined;
}

function monthlyWindow(
  credits: z.infer<typeof BillingSchema>['credits'],
  subscription: z.infer<typeof SubscriptionSchema>
): UsageWindow[] {
  const active = subscription?.status === 'active' ? subscription : null;
  const total = planCredits(active?.planId ?? credits?.planId);
  const left = credits?.monthlyCredits;
  if (left === undefined || total === undefined) return [];
  const extra =
    Math.max(0, credits?.purchasedCredits ?? 0) + Math.max(0, credits?.freeCredits ?? 0);
  const plan = Math.max(total, left);
  return [
    {
      label: 'Monthly',
      used: plan - left,
      limit: plan + extra,
      resetAt: resetTime(active?.currentPeriodEnd),
    },
  ];
}

export function commandCodeUsage(
  payload: unknown,
  subscriptionPayload: unknown = null
): {
  windows: UsageWindow[];
  balances: UsageBalance[];
} {
  const parsed = BillingSchema.safeParse(payload);
  if (!parsed.success) throw new Error('Command Code usage response was malformed.');
  const { credits, windowLimits } = parsed.data;
  const windows = [
    ...WINDOWS.flatMap(([key, label]) => {
      const window = windowLimits?.[key];
      if (!window) return [];
      return [{ label, used: window.used, limit: window.cap, resetAt: resetTime(window.resetAt) }];
    }),
    ...monthlyWindow(credits, SubscriptionSchema.parse(subscriptionPayload)),
  ];
  const balances = [
    ...balance('Plan credits', [credits?.monthlyCredits]),
    ...balance('Extra credits', [credits?.purchasedCredits, credits?.freeCredits]),
  ];
  if (balances.length === 0 && windows.length === 0) {
    throw new Error('Command Code usage response had no usable balances or windows.');
  }
  return { windows, balances };
}
