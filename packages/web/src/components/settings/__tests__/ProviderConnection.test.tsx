import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnrichedProvider } from '../provider-status.ts';
import { providerFixture } from './provider-fixture.ts';

const { list, update, test, logout, refresh, toast } = vi.hoisted(() => ({
  list: vi.fn(),
  update: vi.fn(),
  test: vi.fn(),
  logout: vi.fn(),
  refresh: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../lib/api-helpers.ts', () => ({
  listProviders: list,
  updateProvider: update,
  testProvider: test,
  logoutProvider: logout,
  refreshProvider: refresh,
}));
vi.mock('../../../lib/toast.ts', () => ({ toast }));

import { ProviderConnection } from '../ProviderConnection.tsx';

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const noButton = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull();

function show(overrides: Partial<EnrichedProvider>) {
  const handlers = { onChanged: vi.fn(async () => {}), onSignIn: vi.fn(), onEditServer: vi.fn() };
  const provider = providerFixture(overrides);
  list.mockResolvedValue({ providers: [provider] });
  render(<ProviderConnection provider={provider} signingIn={false} {...handlers} />);
  return handlers;
}

const signedIn = (extra: object = {}) => ({
  id: 'anthropic',
  displayName: 'Anthropic',
  isAuthenticated: true,
  method: 'oauth' as const,
  ...extra,
});

describe('ProviderConnection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const call of [update, logout, refresh])
      call.mockReset().mockResolvedValue({ success: true });
    test.mockReset().mockResolvedValue({ healthy: true });
  });
  afterEach(cleanup);

  it('saves a new key and clears the field', async () => {
    const { onChanged } = show({ providerId: 'glm', available: false });
    expect(screen.getByText('No key saved')).toBeTruthy();
    expect(button('Save key').disabled).toBe(true);
    noButton('Remove key');
    noButton('Sign in');

    const field = screen.getByLabelText('API key') as HTMLInputElement;
    fireEvent.input(field, { target: { value: ' sk-test ' } });
    fireEvent.click(button('Save key'));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith('p1', {}, { apiKey: 'sk-test' });
    expect(field.value).toBe('');
  });

  it('keeps the typed key when saving fails', async () => {
    update.mockRejectedValue(new Error('Keychain is locked'));
    show({ providerId: 'glm' });
    const field = screen.getByLabelText('API key') as HTMLInputElement;
    fireEvent.input(field, { target: { value: 'sk-test' } });
    fireEvent.click(button('Save key'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Keychain is locked'));
    expect(field.value).toBe('sk-test');
  });

  it('offers sign-in to a signed-out account', () => {
    const { onSignIn } = show({
      providerId: 'anthropic-copilot',
      authType: 'oauth',
      available: false,
    });
    expect(screen.getByText('Not signed in')).toBeTruthy();
    noButton('Sign out');
    expect(screen.queryByLabelText('API key')).toBeNull();

    fireEvent.click(button('Sign in'));
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it('names the Claude account, and lets it sign out or switch', async () => {
    show({
      providerId: 'anthropic',
      displayName: 'Anthropic',
      authType: 'oauth',
      authStatus: signedIn({ user: { email: 'ada@example.test' } }),
    });
    expect(screen.getByText('Signed in as ada@example.test')).toBeTruthy();
    expect(screen.getByText('No key saved')).toBeTruthy();
    expect(button('Switch account')).toBeTruthy();

    fireEvent.click(button('Sign out'));
    await waitFor(() => expect(logout).toHaveBeenCalledWith('anthropic'));
    expect(toast.success).toHaveBeenCalledWith('Signed out of Anthropic');
  });

  it('cannot sign out of an account HyperNeo does not own', () => {
    show({
      providerId: 'anthropic',
      authType: 'oauth',
      authStatus: signedIn({ credentialSource: 'inherited' }),
    });
    expect(screen.getByText('Using your Claude Code sign-in')).toBeTruthy();
    noButton('Sign out');
  });

  it('removes a saved key, and says why when it cannot', async () => {
    logout.mockResolvedValue({ success: false, error: 'Managed by environment variables' });
    show({ providerId: 'anthropic', authStatus: signedIn({ method: 'api_key' }) });
    noButton('Sign out');
    expect(button('Sign in')).toBeTruthy();

    fireEvent.click(button('Remove key'));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Managed by environment variables')
    );
  });

  it('refreshes a sign-in that needs it', async () => {
    const { onChanged } = show({
      providerId: 'anthropic-codex',
      authType: 'oauth',
      authStatus: signedIn({ needsRefresh: true }),
    });
    expect(screen.getByText('The sign-in needs a refresh')).toBeTruthy();
    fireEvent.click(button('Refresh sign-in'));

    await waitFor(() => expect(refresh).toHaveBeenCalledWith('anthropic-codex'));
    expect(onChanged).toHaveBeenCalled();
  });

  it('saves a Kimi region at once and keeps the other settings', async () => {
    const models = [{ id: 'kimi-k3' }];
    show({ configJson: JSON.stringify({ region: 'china', models }) });
    const region = screen.getByRole('combobox') as HTMLSelectElement;
    expect(region.value).toBe('china');
    fireEvent.change(region, { target: { value: 'global' } });

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(JSON.parse(update.mock.calls[0][1].configJson)).toEqual({ region: 'global', models });
  });

  it('tests the connection and shows the reason for a failure beside it', async () => {
    test.mockResolvedValue({ healthy: false, error: 'HTTP 401' });
    const { onChanged } = show({ lastHealthCheckAt: Date.now(), healthStatus: 'healthy' });
    expect(screen.getByText('Worked just now')).toBeTruthy();

    fireEvent.click(button('Test connection'));
    expect((await screen.findByRole('alert')).textContent).toBe('HTTP 401');
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

    test.mockResolvedValue({ healthy: true });
    await waitFor(() => expect(button('Test connection').disabled).toBe(false));
    fireEvent.click(button('Test connection'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Kimi works'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('edits a custom server in place of a key', () => {
    const { onEditServer } = show({
      providerId: 'custom:lm',
      kind: 'custom_endpoint',
      baseUrl: 'http://localhost:1234/v1',
    });
    expect(screen.getByText('http://localhost:1234/v1')).toBeTruthy();
    expect(screen.queryByLabelText('API key')).toBeNull();
    fireEvent.click(button('Edit server'));
    expect(onEditServer).toHaveBeenCalledTimes(1);
  });
});
