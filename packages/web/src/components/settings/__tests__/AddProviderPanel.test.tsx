import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const { mockCreateProvider, mockLoginProvider, mockToastSuccess } = vi.hoisted(() => ({
  mockCreateProvider: vi.fn(),
  mockLoginProvider: vi.fn(),
  mockToastSuccess: vi.fn(),
}));

vi.mock('../../../lib/api-helpers.ts', () => ({
  createProvider: (params: unknown, creds?: unknown) => mockCreateProvider(params, creds),
  loginProvider: (providerId: string) => mockLoginProvider(providerId),
  listCustomEndpointModels: vi.fn(),
}));

vi.mock('../../../lib/toast.ts', () => ({
  toast: {
    error: vi.fn(),
    success: (msg: string) => mockToastSuccess(msg),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('../CustomEndpointEditor.tsx', () => ({
  EndpointEditor: ({ state, onClose }: { state: { id: string }; onClose: () => void }) => (
    <button type="button" data-testid="editor-modal" onClick={onClose}>
      {state.id}
    </button>
  ),
  presetToEditor: (preset: { template: { id?: string } }) => ({
    id: preset.template.id,
  }),
  editorToConfig: vi.fn(),
  validateEditor: vi.fn(() => null),
  testCustomEndpoint: vi.fn(),
}));

import { AddProviderPanel } from '../AddProviderPanel.tsx';

function open(existingProviderIds: string[] = []) {
  const handlers = {
    onClose: vi.fn(),
    onProviderAdded: vi.fn(),
    onSignInStarted: vi.fn(),
  };
  render(<AddProviderPanel existingProviderIds={existingProviderIds} {...handlers} />);
  return handlers;
}

const button = (name: RegExp | string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const enterKey = (value: string) =>
  fireEvent.input(screen.getByLabelText('API key'), { target: { value } });

describe('AddProviderPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockCreateProvider.mockResolvedValue({
      success: true,
      provider: { id: '1' },
    });
  });

  afterEach(cleanup);

  it('offers every provider that is not added yet', () => {
    open(['anthropic']);

    expect(screen.queryByRole('button', { name: /^Anthropic\b(?!-)/ })).toBeNull();
    expect(screen.getByText('Already added: Anthropic')).toBeTruthy();
    for (const name of [/OpenAI Codex/, /Kimi/, /MiniMax/, /LM Studio/]) {
      expect(button(name)).toBeTruthy();
    }
  });

  it('finds a provider by name or description', () => {
    open();
    const search = screen.getByLabelText('Search providers');

    fireEvent.input(search, { target: { value: 'moonshot' } });
    expect(button(/Kimi/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /OpenRouter/ })).toBeNull();

    fireEvent.input(search, { target: { value: 'nothing like this' } });
    expect(screen.getByText('No provider matches “nothing like this”.')).toBeTruthy();
  });

  it('connects a provider with a key', async () => {
    const { onClose, onProviderAdded } = open();
    fireEvent.click(button(/DeepSeek/));
    expect(button('Connect').disabled).toBe(true);

    enterKey('  sk-test  ');
    fireEvent.submit(screen.getByLabelText('API key').closest('form')!);

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockCreateProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'deepseek',
        kind: 'built_in',
        authType: 'api_key',
      }),
      { apiKey: 'sk-test' }
    );
    expect(onProviderAdded).toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith('DeepSeek added');
  });

  it('shows every step inline in the page and keeps keyboard focus in it', async () => {
    open();
    const focusInside = (name: string) =>
      waitFor(() =>
        expect(screen.getByRole('region', { name }).contains(document.activeElement)).toBe(true)
      );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText('Search providers'));
    button(/DeepSeek/).focus();
    fireEvent.click(button(/DeepSeek/));
    await focusInside('Connect DeepSeek');
    expect(screen.queryByRole('dialog')).toBeNull();

    button('All providers').focus();
    fireEvent.click(button('All providers'));
    await focusInside('Add provider');
  });

  it.each([
    ['the close button', () => fireEvent.click(button('Close'))],
    [
      'Escape',
      () =>
        fireEvent.keyDown(screen.getByLabelText('Search providers'), {
          key: 'Escape',
        }),
    ],
  ])('collapses with %s', (_name, leave) => {
    const { onClose } = open();
    leave();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('saves the Kimi account region with the key', async () => {
    open();
    fireEvent.click(button(/Kimi/));
    fireEvent.change(screen.getByLabelText('Account region'), {
      target: { value: 'global' },
    });
    enterKey('sk-test');
    fireEvent.click(button('Connect'));

    await waitFor(() =>
      expect(mockCreateProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          configJson: JSON.stringify({ region: 'global' }),
        }),
        { apiKey: 'sk-test' }
      )
    );
  });

  it('adds a provider that needs no key', async () => {
    open();
    fireEvent.click(button(/^Ollama Models on this computer/));
    expect(screen.queryByLabelText('API key')).toBeNull();
    fireEvent.click(button('Add Ollama'));

    await waitFor(() =>
      expect(mockCreateProvider).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'ollama', authType: 'none' }),
        undefined
      )
    );
  });

  it('keeps the key on screen and says why when adding fails', async () => {
    mockCreateProvider.mockRejectedValue(new Error('Keychain is locked'));
    const { onClose } = open();
    fireEvent.click(button(/DeepSeek/));
    enterKey('sk-test');
    fireEvent.click(button('Connect'));

    expect((await screen.findByRole('alert')).textContent).toBe('Keychain is locked');
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('sk-test');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('hands a started sign-in over without opening the consent page', async () => {
    const openWindow = vi.spyOn(window, 'open').mockImplementation(() => null);
    mockLoginProvider.mockResolvedValue({
      success: true,
      authUrl: 'https://example.test/oauth',
    });
    const { onSignInStarted } = open();
    fireEvent.click(button(/Anthropic Claude/));
    expect(screen.getByLabelText('API key')).toBeTruthy();
    fireEvent.click(button('Sign in with Claude'));

    await waitFor(() =>
      expect(onSignInStarted).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'anthropic',
          providerName: 'Anthropic',
          authUrl: 'https://example.test/oauth',
        })
      )
    );
    expect(mockCreateProvider).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'anthropic', authType: 'oauth' }),
      undefined
    );
    expect(openWindow).not.toHaveBeenCalled();
    openWindow.mockRestore();
  });

  it('adds nothing when the sign-in cannot start', async () => {
    mockLoginProvider.mockResolvedValue({
      success: false,
      error: 'OAuth denied',
    });
    const { onSignInStarted } = open();
    fireEvent.click(button(/GitHub Copilot/));
    fireEvent.click(button('Sign in with GitHub'));

    expect((await screen.findByRole('alert')).textContent).toBe('OAuth denied');
    expect(mockCreateProvider).not.toHaveBeenCalled();
    expect(onSignInStarted).not.toHaveBeenCalled();
  });

  it('returns to the list from a provider and from a custom endpoint', () => {
    open(['custom:lmstudio']);
    fireEvent.click(button(/DeepSeek/));
    fireEvent.click(button('All providers'));
    fireEvent.click(button(/LM Studio/));
    expect(screen.getByTestId('editor-modal').textContent).toBe('lmstudio-2');
    fireEvent.click(screen.getByTestId('editor-modal'));
    expect(screen.getByLabelText('Search providers')).toBeTruthy();
  });
});
