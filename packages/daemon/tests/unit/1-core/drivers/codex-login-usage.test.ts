import { describe, expect, test } from 'bun:test';
import { createCodexLoginUsage } from '../../../../src/lib/drivers/codex-login-usage.ts';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const WEEK_RESET = '2026-12-14T12:00:00.000Z';
const FIVE_RESET = '2026-12-10T14:00:00.000Z';
const window = (usedPercent: number, windowDurationMins: number, resetsAt: string) => ({
  usedPercent,
  windowDurationMins,
  resetsAt: Date.parse(resetsAt) / 1000,
});
const week = window(73, 10_080, WEEK_RESET);
const five = window(20, 300, FIVE_RESET);
const snapshot = (primary: unknown, secondary: unknown = null) => ({
  accountId: 'account-synthetic',
  rateLimits: { limitId: 'codex', limitName: null, primary, secondary },
});
const WEEKLY = { usedPercent: 73, resetAt: WEEK_RESET };
const FIVE_HOUR = { usedPercent: 20, resetAt: FIVE_RESET };

function fixture(answer: () => unknown) {
  const state = { now: NOW, asked: 0 };
  const deps = {
    rateLimits: async () => {
      state.asked++;
      return answer();
    },
    now: () => state.now,
  };
  return { state, deps };
}
const codex = (usage: Awaited<ReturnType<ReturnType<typeof createCodexLoginUsage>>>) =>
  usage['codex-desktop'];

describe('createCodexLoginUsage', () => {
  test('puts a 7-day primary window under weekly and says there is no 5-hour window', async () => {
    expect(codex(await createCodexLoginUsage(fixture(() => snapshot(week)).deps)())).toEqual({
      fiveHour: 'unknown',
      weekly: WEEKLY,
      reason: 'Codex reports no 5-hour window for this plan.',
      checkedAt: NOW,
    });
  });

  test.each([
    ['5-hour first', snapshot(five, week)],
    ['7-day first', snapshot(week, five)],
  ])('maps both windows by length, %s', async (_order, answer) => {
    expect(codex(await createCodexLoginUsage(fixture(() => answer).deps)())).toEqual({
      fiveHour: FIVE_HOUR,
      weekly: WEEKLY,
      checkedAt: NOW,
    });
  });

  test('keeps a true 0 percent as a figure', async () => {
    expect(
      codex(
        await createCodexLoginUsage(fixture(() => snapshot(window(0, 10_080, WEEK_RESET))).deps)()
      )
    ).toMatchObject({
      weekly: { usedPercent: 0, resetAt: WEEK_RESET },
    });
  });

  test('never takes a window of another length for either figure', async () => {
    const usage = codex(
      await createCodexLoginUsage(fixture(() => snapshot(window(5, 43_200, WEEK_RESET))).deps)()
    );
    expect(usage).toMatchObject({ fiveHour: 'unknown', weekly: 'unknown' });
    expect(usage.reason).toContain('no 7-day window');
  });

  test('turns a window past its reset unknown, also while cached', async () => {
    const { deps, state } = fixture(() => snapshot(week, window(95, 300, '2026-12-10T12:01:00Z')));
    const read = createCodexLoginUsage(deps);
    expect(codex(await read())).toMatchObject({ fiveHour: { usedPercent: 95 }, weekly: WEEKLY });
    state.now += 60_000;
    expect(codex(await read())).toEqual({
      fiveHour: 'unknown',
      weekly: WEEKLY,
      reason: 'The 5-hour window has reset since Codex reported it.',
      checkedAt: NOW,
    });
    expect(state.asked).toBe(1);
  });

  test.each([null, {}, { rateLimits: null }, snapshot(null), 'nonsense'])(
    'shows an empty answer (%p) as unknown',
    async (answer) => {
      const usage = codex(await createCodexLoginUsage(fixture(() => answer).deps)());
      expect(usage).toMatchObject({ fiveHour: 'unknown', weekly: 'unknown' });
      expect(usage.reason).toBeString();
    }
  );

  test('shows a failed read as unknown without repeating the error', async () => {
    const usage = codex(
      await createCodexLoginUsage(
        fixture(() => {
          throw new Error('person@example.test');
        }).deps
      )()
    );
    expect(usage).toMatchObject({ fiveHour: 'unknown', weekly: 'unknown', checkedAt: NOW });
    expect(usage.reason).toContain('did not answer');
    expect(JSON.stringify(usage)).not.toContain('example.test');
  });

  test('names no account', async () => {
    const usage = codex(await createCodexLoginUsage(fixture(() => snapshot(week)).deps)());
    expect(usage.weekly).toEqual(WEEKLY);
    expect(JSON.stringify(usage)).not.toContain('account-synthetic');
  });

  test('asks Codex once within five minutes, and again afterwards', async () => {
    const { deps, state } = fixture(() => snapshot(week));
    const read = createCodexLoginUsage(deps);
    await Promise.all([read(), read()]);
    state.now += 299_999;
    expect(codex(await read()).checkedAt).toBe(NOW);
    expect(state.asked).toBe(1);
    state.now += 1;
    expect(codex(await read()).checkedAt).toBe(NOW + 300_000);
    expect(state.asked).toBe(2);
  });

  test('never shows the last figure after Codex stops answering', async () => {
    let up = true;
    const { deps, state } = fixture(() => (up ? snapshot(week) : null));
    const read = createCodexLoginUsage(deps);
    expect(codex(await read()).weekly).toEqual(WEEKLY);
    up = false;
    state.now += 300_000;
    expect(codex(await read()).weekly).toBe('unknown');
  });
});
