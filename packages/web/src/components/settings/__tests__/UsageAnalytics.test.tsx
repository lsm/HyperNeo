import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, expect, test, vi } from 'vitest';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../../lib/connection-manager', () => ({
  connectionManager: { getHubIfConnected: () => ({ request }) },
}));
import { UsageAnalytics } from '../UsageAnalytics.tsx';

afterEach(() => {
  cleanup();
  request.mockReset();
});

const row = (group: string, extra: Record<string, unknown> = {}) => ({
  bucket: '2026-12-01T00:00:00.000Z',
  group,
  calls: 3,
  uncachedInput: 1_200,
  cacheWrite: 400,
  cacheRead: 2_400,
  output: 300,
  reasoning: null,
  cacheHitRate: 0.6,
  contextMedian: 20_000,
  contextP90: 40_000,
  compactions: 1,
  weightedInput: 2_140,
  ...extra,
});

test('reads usage.query and splits it by the chosen group and bucket', async () => {
  request.mockResolvedValue({
    rows: [
      row('claude'),
      row('codex', { cacheWrite: null, cacheRead: null, cacheHitRate: null }),
    ],
    unavailable: ['copilot-cli'],
  });
  render(<UsageAnalytics />);

  await screen.findByText('claude');
  expect(request).toHaveBeenLastCalledWith('operation.invoke', {
    name: 'usage.query',
    input: expect.objectContaining({ bucket: 'day', groupBy: 'source' }),
  });
  const { input } = request.mock.calls[0][1];
  expect(Date.parse(input.to) - Date.parse(input.from)).toBe(7 * 86_400_000);
  expect(screen.getByText('60%')).toBeTruthy();
  expect(screen.getByText('not reported')).toBeTruthy();
  expect(screen.getByText(/copilot-cli/)).toBeTruthy();

  fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'attribution' } });
  fireEvent.change(screen.getByLabelText('Bucket'), { target: { value: 'hour' } });
  fireEvent.change(screen.getByLabelText('Range'), { target: { value: '1' } });
  await waitFor(() =>
    expect(request).toHaveBeenLastCalledWith('operation.invoke', {
      name: 'usage.query',
      input: expect.objectContaining({ bucket: 'hour', groupBy: 'attribution' }),
    })
  );
  const last = request.mock.calls.at(-1)![1].input;
  expect(Date.parse(last.to) - Date.parse(last.from)).toBe(86_400_000);
});
