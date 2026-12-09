import { describe, expect, test, vi } from 'vitest';
import { SessionLinkRetry } from '../../../../src/lib/neo/session-link-retry';

const local = { adapter: 'claude-desktop', id: 'worker' };
const attached = { ...local, daemon: 'paired' };

describe('SessionLinkRetry', () => {
  test('rechecks connecting links at the planned intervals and stops after recovery', async () => {
    vi.useFakeTimers();
    const ensure = vi
      .fn<() => Promise<'connecting' | 'on'>>()
      .mockResolvedValueOnce('connecting')
      .mockResolvedValueOnce('connecting')
      .mockResolvedValueOnce('connecting')
      .mockResolvedValueOnce('connecting')
      .mockResolvedValueOnce('on');
    const retry = new SessionLinkRetry(async () => true, ensure, vi.fn());
    try {
      retry.observe(attached, 'connecting');
      retry.observe(attached, 'connecting');
      for (const [index, minutes] of [1, 2, 5, 10, 10].entries()) {
        await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
        expect(ensure).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(1);
        expect(ensure).toHaveBeenNthCalledWith(index + 1, attached);
      }
      await vi.advanceTimersByTimeAsync(600_000);
      expect(ensure).toHaveBeenCalledTimes(5);
    } finally {
      retry.dispose();
      vi.useRealTimers();
    }
  });

  test('drops expired links and keeps identical ids on different daemons separate', async () => {
    vi.useFakeTimers();
    const ensure = vi.fn<(_ref: typeof attached | typeof local) => Promise<'connecting'>>();
    ensure.mockResolvedValue('connecting');
    const retry = new SessionLinkRetry(async (ref) => !!ref.daemon, ensure, vi.fn());
    try {
      retry.observe(local, 'connecting');
      retry.observe(attached, 'connecting');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ensure.mock.calls).toEqual([[attached]]);
      retry.observe(attached, 'refused');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(ensure).toHaveBeenCalledTimes(1);
    } finally {
      retry.dispose();
      vi.useRealTimers();
    }
  });
});
