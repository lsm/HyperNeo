import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import { afterEach, expect, test, vi } from 'vitest';
const { request, hub } = vi.hoisted(() => ({
  request: vi.fn(),
  hub: { connected: true },
}));
vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: { getHubIfConnected: () => (hub.connected ? { request } : null) },
}));
import { UsageLedger } from '../UsageLedger.tsx';

const row = (bucket: string, group: string, extra: Record<string, unknown> = {}) => ({
  bucket,
  group,
  calls: 2,
  uncachedInput: 1000,
  cacheWrite: 100,
  cacheRead: 3000,
  output: 500,
  reasoning: null,
  cacheHitRate: 0.73,
  contextMedian: 40_000,
  contextP90: 90_000,
  compactions: 1,
  weightedInput: 1425,
  cacheInput: 4100,
  ...extra,
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  request.mockReset();
  hub.connected = true;
});

const lastInput = () => request.mock.calls.at(-1)?.[1] as { name: string; input: any };

test('the page asks usage.query for the last 7 days by day and source', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-02T12:00:00.000Z'));
  request.mockResolvedValue({ rows: [], unavailable: [] });
  render(<UsageLedger />);
  await act(async () => {});
  expect(lastInput()).toEqual({
    name: 'usage.query',
    input: {
      from: '2026-11-25T12:00:00.000Z',
      to: '2026-12-02T12:00:00.000Z',
      bucket: 'day',
      groupBy: 'source',
    },
  });
  expect(screen.getByText('No model calls in this range.')).toBeTruthy();
});

test('changing range, bucket and split asks again with those values', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-02T12:00:00.000Z'));
  request.mockResolvedValue({ rows: [], unavailable: [] });
  render(<UsageLedger />);
  await act(async () => {});
  fireEvent.change(screen.getByLabelText('Range'), { target: { value: '24h' } });
  fireEvent.change(screen.getByLabelText('Bucket'), { target: { value: 'hour' } });
  fireEvent.change(screen.getByLabelText('Split by'), { target: { value: 'attribution' } });
  await act(async () => {});
  expect(lastInput().input).toEqual({
    from: '2026-12-01T12:00:00.000Z',
    to: '2026-12-02T12:00:00.000Z',
    bucket: 'hour',
    groupBy: 'attribution',
  });
});

test('totals per group add every bucket, and unreported cache reads as not reported', async () => {
  request.mockResolvedValue({
    rows: [
      row('2026-12-01T00:00:00.000Z', 'claude'),
      row('2026-12-02T00:00:00.000Z', 'claude', { calls: 3, output: 700 }),
      row('2026-12-02T00:00:00.000Z', 'codex', {
        cacheWrite: null,
        cacheRead: null,
        cacheHitRate: null,
        cacheInput: null,
        compactions: 0,
      }),
      row('2026-12-01T00:00:00.000Z', 'gpt', {
        uncachedInput: 5500,
        cacheWrite: null,
        cacheRead: 1000,
        cacheHitRate: 1000 / 6000,
        cacheInput: 6000,
      }),
    ],
    unavailable: ['space', 'copilot-cli'],
  });
  render(<UsageLedger />);
  await act(async () => {});
  const totals = screen.getByRole('table', { name: 'Totals' });
  const claude = within(totals).getByRole('row', { name: /claude/ });
  expect(within(claude).getByText('5')).toBeTruthy();
  expect(within(claude).getByText('1.2k')).toBeTruthy();
  const codex = within(totals).getByRole('row', { name: /codex/ });
  expect(within(codex).getByText('not reported')).toBeTruthy();
  const gpt = within(totals).getByRole('row', { name: /gpt/ });
  expect(within(gpt).getByText('17%')).toBeTruthy();
  const buckets = screen.getByRole('table', { name: 'By bucket' });
  expect(within(buckets).getAllByRole('row')).toHaveLength(5);
  expect(within(buckets).getAllByText('73%').length).toBe(2);
  expect(
    screen.getByText(
      "Spaces and Copilot don't report model usage, so their calls are not counted here."
    )
  ).toBeTruthy();
  expect(screen.queryByText(/usage unavailable|\bspace\b/)).toBeNull();
});

test('a failed query shows its reason', async () => {
  request.mockRejectedValue(new Error('Unknown read DB op'));
  render(<UsageLedger />);
  await act(async () => {});
  expect((await screen.findByRole('alert')).textContent).toContain('Unknown read DB op');
});

test('month buckets are labelled by their UTC month in any time zone', async () => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  request.mockResolvedValue({ rows: [row('2026-12-01T00:00:00.000Z', 'claude')], unavailable: [] });
  try {
    render(<UsageLedger />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('Bucket'), { target: { value: 'month' } });
    await act(async () => {});
    const buckets = screen.getByRole('table', { name: 'By bucket' });
    expect(within(buckets).getByText('Dec 2026')).toBeTruthy();
  } finally {
    process.env.TZ = zone;
  }
});

test('a 0% bucket adds only its cache-reporting input to the total', async () => {
  request.mockResolvedValue({
    rows: [
      row('2026-12-01T00:00:00.000Z', 'mixed', {
        uncachedInput: 11_000,
        cacheRead: 0,
        cacheHitRate: 0,
        cacheInput: 1000,
      }),
      row('2026-12-02T00:00:00.000Z', 'mixed', {
        uncachedInput: 0,
        cacheRead: 500,
        cacheHitRate: 1,
        cacheInput: 500,
      }),
    ],
    unavailable: [],
  });
  render(<UsageLedger />);
  await act(async () => {});
  const totals = screen.getByRole('table', { name: 'Totals' });
  expect(within(within(totals).getByRole('row', { name: /mixed/ })).getByText('33%')).toBeTruthy();
});

test('a disconnected page says to reconnect instead of rendering nothing', async () => {
  hub.connected = false;
  render(<UsageLedger />);
  await act(async () => {});
  expect(screen.getByRole('alert').textContent).toContain('Reconnect');
  expect(request).not.toHaveBeenCalled();
});

test('a failed refresh does not keep the previous rows under the new pickers', async () => {
  request.mockResolvedValueOnce({
    rows: [row('2026-12-01T00:00:00.000Z', 'claude')],
    unavailable: [],
  });
  render(<UsageLedger />);
  await act(async () => {});
  expect(screen.getByRole('table', { name: 'Totals' })).toBeTruthy();
  request.mockRejectedValueOnce(new Error('Unknown read DB op'));
  fireEvent.change(screen.getByLabelText('Split by'), { target: { value: 'model' } });
  await screen.findByRole('alert');
  expect(screen.queryByRole('table', { name: 'Totals' })).toBeNull();
});
