import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerFixture } from './provider-fixture.ts';

const { usage, save } = vi.hoisted(() => ({ usage: vi.fn(), save: vi.fn() }));
vi.mock('../provider-config.ts', async (original) => ({
  ...(await original<typeof import('../provider-config.ts')>()),
  saveProviderConfig: save,
}));
vi.mock('../../../lib/operations.ts', () => ({ invokeOperation: usage }));
vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: { getHubIfConnected: () => 'hub' },
}));

import { ProviderUsage } from '../ProviderUsage.tsx';

const reply = (windows: object[], balances?: object[]) => ({
  supported: true,
  provider: 'glm',
  windows,
  ...(balances ? { balances } : {}),
});
const window = (label: string, used: number, limit = 100, resetAt: string | null = null) => ({
  label,
  used,
  limit,
  resetAt,
});
const signedIn = (credentialVersion: number) => ({
  id: 'glm',
  displayName: 'Z.ai',
  isAuthenticated: true,
  credentialVersion,
});
const glm = (extra: object = {}) =>
  providerFixture({ providerId: 'glm', available: true, authStatus: signedIn(1), ...extra });
const meter = (name: string) => screen.getByRole('meter', { name }).getAttribute('aria-valuenow');

describe('ProviderUsage', () => {
  beforeEach(() => {
    usage.mockReset();
    save.mockReset();
  });
  afterEach(cleanup);

  it('shows each window as a share of its limit, and the balances', async () => {
    const later = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const earlier = new Date(Date.now() - 1000).toISOString();
    usage.mockResolvedValue(
      reply(
        [
          window('5 hours', 30, 50, later),
          window('7 days', 999, 1000, earlier),
          window('Monthly', 120),
        ],
        [
          { label: 'Balance', amount: 110.5, currency: 'CNY' },
          { label: 'Credits', amount: 7, currency: 'credits' },
        ]
      )
    );
    render(<ProviderUsage provider={glm()} />);
    expect(screen.getByText('Reading usage…')).toBeTruthy();

    await screen.findByText('60% used');
    expect(usage).toHaveBeenCalledWith(
      'hub',
      'settings.provider.usage',
      { providerId: 'glm' },
      { timeout: 60_000 }
    );
    expect(meter('5 hours used')).toBe('60');
    expect(meter('7 days used')).toBe('99');
    expect(meter('Monthly used')).toBe('100');
    expect(screen.getAllByText(/^Resets/)).toHaveLength(1);
    expect(screen.getByText(/110\.50/)).toBeTruthy();
    expect(screen.getByText('7 credits')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('offers to count extra credits, off until saved', async () => {
    const extra = [{ label: 'Extra credits', amount: 25, currency: 'USD', extra: true }];
    usage.mockResolvedValue(reply([window('Monthly', 30, 30)], extra));
    save.mockResolvedValue(undefined);
    const { rerender } = render(<ProviderUsage provider={glm()} />);

    const toggle = await screen.findByRole('switch', { name: 'Use extra credits' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(save).toHaveBeenCalledWith('p1', { useExtraCredits: true });

    rerender(<ProviderUsage provider={glm({ configJson: '{"useExtraCredits":true}' })} />);
    const on = await screen.findByRole('switch', { name: 'Use extra credits' });
    expect(on.getAttribute('aria-checked')).toBe('true');
  });

  it('shows nothing for a provider that reports no usage', async () => {
    usage.mockResolvedValue({ supported: false, provider: 'glm', reason: 'not_supported' });
    const { container } = render(<ProviderUsage provider={glm()} />);
    await waitFor(() => expect(container.textContent).toBe(''));
  });

  it('says why a provider that has usage did not give it', async () => {
    usage.mockResolvedValue({
      supported: false,
      provider: 'glm',
      reason: 'not_supported',
      detail: 'Signed in to a different account.',
    });
    render(<ProviderUsage provider={glm()} />);
    expect(await screen.findByText('Signed in to a different account.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh usage' })).toBeTruthy();
    expect(screen.queryByText('This account has no limit or balance to show.')).toBeNull();
  });

  it.each([
    ['switched off', { isEnabled: false }],
    ['not connected', { available: false, authStatus: undefined }],
  ])('does not ask a provider that is %s', (_name, extra) => {
    const { container } = render(<ProviderUsage provider={glm(extra)} />);
    expect(container.textContent).toBe('');
    expect(usage).not.toHaveBeenCalled();
  });

  it('shows a custom server only once it has usage', async () => {
    usage.mockResolvedValue(reply([window('5 hours', 10)]));
    const { container } = render(<ProviderUsage provider={glm({ kind: 'custom_endpoint' })} />);
    expect(container.textContent).toBe('');
    expect(await screen.findByText('10% used')).toBeTruthy();
  });

  it('shows why usage could not be read and tries again', async () => {
    usage.mockRejectedValueOnce(new Error('Z.ai usage request failed with status 500.'));
    render(<ProviderUsage provider={glm()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('status 500');

    usage.mockResolvedValue(reply([window('5 hours', 10)]));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }));
    await screen.findByText('10% used');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops the old usage when the key changes', async () => {
    usage.mockResolvedValueOnce(reply([window('5 hours', 10)]));
    const { rerender } = render(<ProviderUsage provider={glm()} />);
    await screen.findByText('10% used');

    usage.mockResolvedValue(reply([window('5 hours', 70)]));
    rerender(<ProviderUsage provider={glm({ authStatus: signedIn(2) })} />);
    expect(screen.queryByText('10% used')).toBeNull();
    await screen.findByText('70% used');
    expect(usage).toHaveBeenCalledTimes(2);
  });

  it('says so when the account has nothing to show', async () => {
    usage.mockResolvedValue(reply([]));
    render(<ProviderUsage provider={glm()} />);
    expect(await screen.findByText('This account has no limit or balance to show.')).toBeTruthy();
  });
});
