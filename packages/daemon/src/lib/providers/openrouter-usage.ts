import type { UsageBalance, UsageWindow } from '@hyperneo/shared/provider';
import { z } from 'zod';

const IntervalSchema = z.enum(['daily', 'weekly', 'monthly']).nullable();
const KeySchema = z.object({
  data: z.object({
    limit: z.number().nullable(),
    limit_remaining: z.number().nullable(),
    limit_reset: z.string().nullable(),
    budgets: z
      .array(
        z.object({
          scope: z.string(),
          limit_usd: z.number(),
          spend_usd: z.number(),
          reset_interval: IntervalSchema,
          resets_at: z.string().nullable(),
        })
      )
      .default([]),
  }),
});
const CreditsSchema = z.object({
  data: z.object({ total_credits: z.number(), total_usage: z.number() }),
});

const SCOPES = new Map([
  ['key_limit', 'key limit'],
  ['api_key', 'key budget'],
  ['workspace_default_key', 'key budget'],
  ['member', 'member budget'],
  ['workspace_default_member', 'member budget'],
  ['workspace', 'workspace budget'],
]);
const INTERVALS = new Map([
  ['daily', 'Daily'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
]);

function windowLabel(scope: string, interval: string | null): string {
  return `${INTERVALS.get(interval ?? '') ?? 'Total'} ${SCOPES.get(scope) ?? 'budget'}`;
}

export function openrouterUsageWindows(payload: unknown): UsageWindow[] {
  const parsed = KeySchema.safeParse(payload);
  if (!parsed.success) throw new Error('OpenRouter usage response was malformed.');
  const { budgets, limit, limit_remaining: remaining, limit_reset: reset } = parsed.data.data;
  const windows = budgets.map((budget) => ({
    label: windowLabel(budget.scope, budget.reset_interval),
    used: budget.spend_usd,
    limit: budget.limit_usd,
    resetAt: budget.resets_at,
  }));
  if (limit === null || remaining === null) return windows;
  if (budgets.some(({ scope }) => scope === 'key_limit')) return windows;
  return [
    ...windows,
    {
      label: windowLabel('key_limit', reset),
      used: limit - remaining,
      limit,
      resetAt: null,
    },
  ];
}

export function openrouterBalances(payload: unknown): UsageBalance[] {
  if (payload === null) return [];
  const parsed = CreditsSchema.safeParse(payload);
  if (!parsed.success) throw new Error('OpenRouter balance response was malformed.');
  const { total_credits: credits, total_usage: used } = parsed.data.data;
  return [{ label: 'Credits', amount: credits - used, currency: 'USD' }];
}
