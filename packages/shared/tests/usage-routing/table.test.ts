import { describe, expect, test } from 'bun:test';
import { usageTable, type UsageReading } from '@hyperneo/shared/usage-routing';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const reading = (label: string, used: number, resetInMs: number | null): UsageReading => ({
  readAt: NOW,
  result: {
    supported: true,
    provider: 'x',
    windows: [
      {
        label,
        used,
        limit: 100,
        resetAt: resetInMs === null ? null : new Date(NOW + resetInMs).toISOString(),
      },
    ],
  },
});

describe('usageTable', () => {
  test('57% of the week used one day in runs out before the reset', () => {
    const [row] = usageTable(['claude'], { claude: reading('7 days', 57, 6 * DAY) }, NOW);
    expect(row.windows[0]).toEqual({
      label: '7 days',
      percentUsed: 57,
      daysToReset: 6,
      percentPerDay: 57,
      projectedPercentAtReset: 399,
      daysToExhaustion: 0.75,
      runsOutBeforeReset: true,
    });
    expect(row.runsOutBeforeReset).toBe(true);
  });

  test('a line spending evenly does not run out', () => {
    const [row] = usageTable(['codex'], { codex: reading('7 days', 50, 3.5 * DAY) }, NOW);
    expect(row.windows[0].projectedPercentAtReset).toBe(100);
    expect(row.windows[0].runsOutBeforeReset).toBe(false);
    expect(row.runsOutBeforeReset).toBe(false);
  });

  test('a window without a reset time or an unread provider has no judgement', () => {
    const rows = usageTable(['a', 'b'], { a: reading('7 days', 90, null) }, NOW);
    expect(rows[0].runsOutBeforeReset).toBeNull();
    expect(rows[1]).toEqual({
      login: 'b',
      known: false,
      windows: [],
      runsOutBeforeReset: null,
      projectedPercentAtReset: null,
    });
  });

  test('a freshly reset window is not projected from a few minutes of use', () => {
    const [row] = usageTable(['a'], { a: reading('7 days', 3, 7 * DAY - 60_000) }, NOW);
    expect(row.runsOutBeforeReset).toBe(false);
  });

  test('early in a window the projection adds the remaining use to what is already used', () => {
    const [row] = usageTable(['a'], { a: reading('7 days', 4.9, 6.99 * DAY) }, NOW);
    expect(row.windows[0].projectedPercentAtReset).toBeGreaterThan(100);
    expect(row.windows[0].runsOutBeforeReset).toBe(true);
  });
});
