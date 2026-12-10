import { webcrypto } from 'node:crypto';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listProviderAuthStatus,
  loginProvider,
  submitProviderCallback,
} from '../../../lib/api-helpers.ts';
import { SetupPage } from '../SetupPage.tsx';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: { getHub: async () => ({ request }) },
}));
vi.mock('../../../lib/api-helpers.ts', () => ({
  loginProvider: vi.fn(),
  submitProviderCallback: vi.fn(),
  listProviderAuthStatus: vi.fn(),
}));

function openSetup(status = 200) {
  history.replaceState(null, '', '/setup');
  location.hash = '#disposable-setup-token';
  const rewrite = vi.spyOn(history, 'replaceState');
  const fetchMock = vi.fn(async () => new Response(null, { status }));
  vi.stubGlobal('fetch', fetchMock);
  return { ...render(<SetupPage />), fetchMock, rewrite };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('SetupPage', () => {
  it('grants before naming and lets the new owner skip each step', async () => {
    const setup = openSetup();
    await setup.findByLabelText('Name this device');
    expect(setup.fetchMock).toHaveBeenCalledWith(
      '/setup',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        body: JSON.stringify({ token: 'disposable-setup-token' }),
      })
    );
    expect(setup.rewrite).toHaveBeenCalledWith(null, '', location.pathname);
    fireEvent.click(setup.getByRole('button', { name: 'Skip' }));
    expect(setup.getByRole('button', { name: 'Sign in to Claude' })).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(setup.getByRole('button', { name: 'Skip' }));
    expect(setup.getByRole('link', { name: 'Skip and open Neo' }).getAttribute('href')).toBe(
      '/neo'
    );
  });

  it('keeps the naming step available after a failed save', async () => {
    request.mockResolvedValue({ ok: false });
    const setup = openSetup();
    const field = await setup.findByLabelText('Name this device');
    fireEvent.input(field, { target: { value: '  Studio  ' } });
    fireEvent.click(setup.getByRole('button', { name: 'Save and continue' }));
    await setup.findByRole('alert');
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'device.rename',
      input: { name: 'Studio' },
    });
    fireEvent.click(setup.getByRole('button', { name: 'Skip' }));
    expect(setup.getByRole('button', { name: 'Sign in to OpenAI' })).toBeTruthy();
  });

  it('uses the existing Claude callback and advances to phone pairing', async () => {
    vi.mocked(loginProvider).mockResolvedValue({
      success: true,
      authUrl: 'https://example.com/claude',
    });
    vi.mocked(submitProviderCallback).mockResolvedValue({ success: true });
    const setup = openSetup();
    fireEvent.click(await setup.findByRole('button', { name: 'Skip' }));
    fireEvent.click(setup.getByRole('button', { name: 'Sign in to Claude' }));
    fireEvent.input(await setup.findByLabelText('Authorization code'), {
      target: { value: 'synthetic-code' },
    });
    fireEvent.click(setup.getByRole('button', { name: 'Submit' }));
    await setup.findByRole('button', { name: 'Start pairing' });
    expect(submitProviderCallback).toHaveBeenCalledWith('anthropic', 'synthetic-code');
  });

  it('advances when the daemon confirms OpenAI device sign-in', async () => {
    vi.mocked(loginProvider).mockResolvedValue({
      success: true,
      userCode: 'SYNTHETIC',
      verificationUri: 'https://example.com/openai',
    });
    vi.mocked(listProviderAuthStatus).mockResolvedValue({
      providers: [{ id: 'anthropic-codex', displayName: 'OpenAI', isAuthenticated: true }],
    });
    const setup = openSetup();
    fireEvent.click(await setup.findByRole('button', { name: 'Skip' }));
    fireEvent.click(setup.getByRole('button', { name: 'Sign in to OpenAI' }));
    await setup.findByText('SYNTHETIC');
    expect(loginProvider).toHaveBeenCalledWith('anthropic-codex');
    await setup.findByRole('button', { name: 'Start pairing' }, { timeout: 4000 });
  });

  it('uses confirmed owner wording only when setup reports an owner', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const used = openSetup(409);
    await used.findByText('This HyperNeo already has an owner. Ask them to allow this browser.');
    expect(await used.findByRole('button', { name: 'Request to join' })).toBeTruthy();
    expect(used.queryByLabelText('Pairing code')).toBeNull();
    expect(used.rewrite).toHaveBeenCalledWith(null, '', '/pair');
    cleanup();

    const invalid = openSetup(401);
    await invalid.findByText('This setup link is invalid or expired. Open a fresh setup link.');
    expect(invalid.queryByText(/already has an owner/)).toBeNull();
    expect(await invalid.findByRole('button', { name: 'Request to join' })).toBeTruthy();
    expect(invalid.queryByLabelText('Pairing code')).toBeNull();
  });
});
