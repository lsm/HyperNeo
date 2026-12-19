import type { UsageWindow } from '@hyperneo/shared/provider';
import { z } from 'zod';

const QuotaSchema = z.object({
  success: z.literal(true),
  data: z.object({
    limits: z.array(
      z.object({
        type: z.string(),
        unit: z.number().optional(),
        number: z.number().optional(),
        percentage: z.number(),
        nextResetTime: z.number().nullish(),
      })
    ),
  }),
});

const FailureSchema = z.object({ success: z.literal(false), code: z.number() });

const LABELS: Readonly<Record<string, string>> = { '3:5': '5 hours', '6:1': '7 days' };

function resetTime(ms: number | null | undefined): string | null {
  const date = new Date(ms ?? Number.NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function glmUsageWindows(payload: unknown): UsageWindow[] {
  const failure = FailureSchema.safeParse(payload);
  if (failure.success) {
    throw new Error(`Z.ai usage request failed with code ${failure.data.code}.`);
  }
  const parsed = QuotaSchema.safeParse(payload);
  if (!parsed.success) throw new Error('Z.ai usage response was malformed.');
  const limits = parsed.data.data.limits.filter(({ type }) => type === 'TOKENS_LIMIT');
  if (limits.length === 0) throw new Error('Z.ai usage response had no token limits.');
  return limits.map((limit) => ({
    label: LABELS[`${limit.unit}:${limit.number}`] ?? 'Token limit',
    used: limit.percentage,
    limit: 100,
    resetAt: resetTime(limit.nextResetTime),
  }));
}
