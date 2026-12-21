import type { UsageReading } from './rank.ts';

export * from './rank.ts';
export * from './record.ts';
export * from './size.ts';
export * from './table.ts';

type PlanWindow = 'unknown' | { usedPercent: number; resetAt: string | null };

export function planReading(
  provider: string,
  usage: { fiveHour: PlanWindow; weekly: PlanWindow; reason?: string },
  readAt: number
): UsageReading {
  const windows = [
    { label: '5 hours', window: usage.fiveHour },
    { label: '7 days', window: usage.weekly },
  ].flatMap(({ label, window }) =>
    window === 'unknown'
      ? []
      : [{ label, used: window.usedPercent, limit: 100, resetAt: window.resetAt }]
  );
  return {
    readAt,
    result: { supported: true, provider, windows },
    note: usage.reason,
  };
}
