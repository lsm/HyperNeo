import type { UsageWindow } from '@hyperneo/shared/provider';
import { z } from 'zod';

const MeterSchema = z.object({ percent: z.number(), resetsAt: z.string() });
const GoUsageSchema = z.object({
  usage: z.object({ rolling: MeterSchema, weekly: MeterSchema, monthly: MeterSchema }),
});

const METERS = [
  ['rolling', '5 hours'],
  ['weekly', '7 days'],
  ['monthly', 'Monthly'],
] as const;

export function opencodeUsageWindows(payload: unknown): UsageWindow[] {
  const parsed = GoUsageSchema.safeParse(payload);
  if (!parsed.success) throw new Error('OpenCode Go usage response was malformed.');
  return METERS.map(([key, label]) => {
    const meter = parsed.data.usage[key];
    const resetAt = new Date(meter.resetsAt);
    return {
      label,
      used: meter.percent,
      limit: 100,
      resetAt: Number.isNaN(resetAt.getTime()) ? null : resetAt.toISOString(),
    };
  });
}
