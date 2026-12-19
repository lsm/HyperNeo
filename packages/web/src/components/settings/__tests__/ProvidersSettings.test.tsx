import { MODEL_LIST_REQUEST_TIMEOUT_MS } from '@hyperneo/shared/provider';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, cleanup, screen, waitFor, fireEvent } from '@testing-library/preact';
import type { ProviderRecord } from '@hyperneo/shared';

const {
  mockNavigateToSettings,
  mockUpdateGlobalSettings,
  mockListProviders,
  mockListProviderAuthStatus,
  mockUpdateProvider,
  mockDeleteProvider,
  mockSetDefaultProvider,
  mockTestProvider,
  mockLoginProvider,
  mockLogoutProvider,
  mockRefreshProvider,
  mockCreateProvider,
  mockToastError,
  mockToastSuccess,
  mockToastWarning,
  mockOnConnected,
  mockIsConnected,
  mockReconnect,
  mockGetHubIfConnected,
  mockOnEvent,
  mockUnsubscribe,
  mockListProviderRemoteModels,
  mockListAvailableModels,
  mockRequest,
} = vi.hoisted(() => ({
  mockNavigateToSettings: vi.fn(),
  mockUpdateGlobalSettings: vi.fn(),
  mockListProviders: vi.fn(),
  mockListProviderAuthStatus: vi.fn(),
  mockUpdateProvider: vi.fn(),
  mockDeleteProvider: vi.fn(),
  mockSetDefaultProvider: vi.fn(),
  mockTestProvider: vi.fn(),
  mockLoginProvider: vi.fn(),
  mockLogoutProvider: vi.fn(),
  mockRefreshProvider: vi.fn(),
  mockCreateProvider: vi.fn(),
  mockToastError: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastWarning: vi.fn(),
  mockOnConnected: vi.fn(),
  mockIsConnected: vi.fn(),
  mockReconnect: vi.fn(),
  mockGetHubIfConnected: vi.fn(),
  mockOnEvent: vi.fn(),
  mockUnsubscribe: vi.fn(),
  mockListProviderRemoteModels: vi.fn(),
  mockListAvailableModels: vi.fn(),
  mockRequest: vi.fn(),
}));

vi.mock('../../../lib/router.ts', () => ({ navigateToSettings: mockNavigateToSettings }));

vi.mock('../../../lib/api-helpers.ts', () => ({
  updateGlobalSettings: (updates: unknown) => mockUpdateGlobalSettings(updates),
  listProviders: () => mockListProviders(),
  listProviderAuthStatus: () => mockListProviderAuthStatus(),
  updateProvider: (id: string, params: unknown, creds?: unknown) =>
    mockUpdateProvider(id, params, creds),
  deleteProvider: (id: string) => mockDeleteProvider(id),
  setDefaultProvider: (id: string) => mockSetDefaultProvider(id),
  testProvider: (id: string) => mockTestProvider(id),
  loginProvider: (providerId: string) => mockLoginProvider(providerId),
  logoutProvider: (providerId: string) => mockLogoutProvider(providerId),
  refreshProvider: (providerId: string) => mockRefreshProvider(providerId),
  createProvider: (params: unknown, creds?: unknown) => mockCreateProvider(params, creds),
  listCustomEndpointModels: vi.fn(),
  listProviderRemoteModels: (id: string, options?: unknown) =>
    mockListProviderRemoteModels(id, options),
  listAvailableModels: () => mockListAvailableModels(),
}));

vi.mock('../../../lib/toast.ts', () => ({
  toast: {
    error: (msg: string) => mockToastError(msg),
    success: (msg: string) => mockToastSuccess(msg),
    info: vi.fn(),
    warning: (msg: string) => mockToastWarning(msg),
  },
}));

vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: {
    onConnected: (timeout?: number) => mockOnConnected(timeout),
    isConnected: () => mockIsConnected(),
    reconnect: () => mockReconnect(),
    getHubIfConnected: () => mockGetHubIfConnected(),
  },
}));

vi.mock('../OAuthModal.tsx', () => ({
  OAuthModal: ({
    providerName,
    onCancel,
    onComplete,
  }: {
    providerName: string;
    onCancel: () => void;
    onComplete: () => void;
  }) => (
    <div data-testid="oauth-modal">
      <span data-testid="oauth-provider-name">{providerName}</span>
      <button data-testid="oauth-cancel-btn" onClick={onCancel}>
        Cancel
      </button>
      <button data-testid="oauth-complete-btn" onClick={onComplete}>
        Complete
      </button>
    </div>
  ),
}));

vi.mock('../AddProviderModal.tsx', () => ({
  AddProviderModal: ({
    onClose,
    onProviderAdded,
    onSignInStarted,
  }: {
    onClose: () => void;
    onProviderAdded: () => void;
    onSignInStarted: (flow: { providerId: string; providerName: string }) => void;
  }) => (
    <div data-testid="add-provider-modal">
      <input data-testid="add-modal-input" />
      <button data-testid="add-modal-close" onClick={onClose}>
        Close
      </button>
      <button
        data-testid="add-modal-sign-in"
        onClick={() => onSignInStarted({ providerId: 'anthropic-codex', providerName: 'Codex' })}
      >
        Sign in
      </button>
      <button data-testid="add-modal-refresh" onClick={onProviderAdded}>
        Refresh
      </button>
      <button
        data-testid="add-modal-done"
        onClick={() => {
          onProviderAdded();
          onClose();
        }}
      >
        Done
      </button>
    </div>
  ),
}));

vi.mock('../SettingsSection.tsx', () => ({
  SettingsGroup: ({ children }: { children: import('preact').ComponentChildren }) => (
    <div data-testid="settings-group">{children}</div>
  ),
  SettingsSection: ({
    title,
    description,
    actions,
    children,
  }: {
    title: string;
    description?: string;
    actions?: import('preact').ComponentChildren;
    children: import('preact').ComponentChildren;
  }) => (
    <div data-testid="settings-section">
      <h3>{title}</h3>
      {description && <p>{description}</p>}
      {actions && <div>{actions}</div>}
      <div>{children}</div>
    </div>
  ),
}));

vi.mock('../../ui/Button.tsx', () => ({
  Button: ({
    children,
    variant,
    size,
    onClick,
    disabled,
    loading,
    fullWidth,
  }: {
    children: import('preact').ComponentChildren;
    variant?: string;
    size?: string;
    onClick?: () => void;
    disabled?: boolean;
    loading?: boolean;
    fullWidth?: boolean;
  }) => (
    <button
      data-testid={`button-${variant || 'primary'}`}
      data-size={size}
      data-fullwidth={fullWidth ? 'true' : undefined}
      disabled={disabled || loading}
      onClick={onClick}
    >
      {loading && <span data-testid="button-loading">Loading...</span>}
      {children}
    </button>
  ),
}));

vi.mock('../CustomEndpointEditor.tsx', () => ({
  EditorModal: () => <div data-testid="editor-modal">Editor</div>,
  presetToEditor: vi.fn(),
  editorToConfig: vi.fn(),
  validateEditor: vi.fn(() => null),
  existingToEditor: vi.fn(() => ({
    mode: 'edit',
    id: 'lm',
    type: 'openai-chat',
    name: 'LM Studio',
    baseUrl: 'http://localhost:1234/v1',
    apiKey: '',
    headersText: '',
    defaultModelId: '',
    models: [],
  })),
  testCustomEndpoint: vi.fn(),
}));

import { ProvidersSettings } from '../ProvidersSettings.tsx';
import { globalStore } from '../../../lib/global-store.ts';
import { ConnectionTimeoutError } from '../../../lib/errors.ts';
import { connectionState } from '../../../lib/state.ts';

function createMockProvider(
  id: string,
  providerId: string,
  overrides: Partial<ProviderRecord & { available: boolean }> = {}
): ProviderRecord & { available: boolean } {
  return {
    id,
    providerId,
    displayName: providerId,
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: false,
    sortOrder: 0,
    healthStatus: 'unknown',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    available: false,
    ...overrides,
  };
}

describe('ProvidersSettings', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    mockListProviders.mockReset();
    mockListProviders.mockResolvedValue({ providers: [] });
    mockListProviderAuthStatus.mockReset();
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });
    mockOnConnected.mockReset();
    mockOnConnected.mockResolvedValue(undefined);
    mockIsConnected.mockReset();
    mockIsConnected.mockReturnValue(false);
    mockReconnect.mockReset();
    mockReconnect.mockResolvedValue(undefined);
    mockUnsubscribe.mockReset();
    mockOnEvent.mockReset();
    mockOnEvent.mockReturnValue(mockUnsubscribe);
    mockGetHubIfConnected.mockReset();
    mockGetHubIfConnected.mockReturnValue({ onEvent: mockOnEvent, request: mockRequest });
    mockRequest.mockReset();
    mockRequest.mockResolvedValue({ models: [], cached: true });
    mockListProviderRemoteModels.mockReset();
    mockListAvailableModels.mockReset();
    mockListAvailableModels.mockResolvedValue({ models: [], cached: true });
    globalStore.systemState.value = null;
    globalStore.settings.value = null;
    mockUpdateGlobalSettings.mockResolvedValue(undefined);
    connectionState.value = 'connecting';
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows loading state initially', async () => {
    let resolvePromise: (value: { providers: (ProviderRecord & { available: boolean })[] }) => void;
    mockListProviders.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePromise = resolve;
        })
    );
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    expect(container.textContent).toContain('Loading providers...');

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalledTimes(1);
    });
    resolvePromise!({ providers: [] });
    await waitFor(() => {
      expect(container.textContent).not.toContain('Loading providers...');
    });
  });

  it('shows empty state when no providers', async () => {
    mockListProviders.mockResolvedValue({ providers: [] });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => {
      expect(container.textContent).toContain('No providers configured');
    });
  });

  it('refetches providers when providers.changed fires', async () => {
    mockListProviders
      .mockResolvedValueOnce({
        providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
      })
      .mockResolvedValueOnce({
        providers: [createMockProvider('2', 'kimi', { displayName: 'Kimi' })],
      });

    const { container, unmount } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    const eventHandler = mockOnEvent.mock.calls.find(
      (call) => call[0] === 'providers.changed'
    )?.[1];
    expect(eventHandler).toBeDefined();

    await act(async () => {
      eventHandler();
    });

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Kimi');
    });
    expect(container.textContent).not.toContain('Anthropic');

    unmount();
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps pre-load event failures in the foreground error state', async () => {
    connectionState.value = 'connected';
    let resolveInitialLoad: (value: { providers: ProviderRecord[] }) => void;
    mockListProviders
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInitialLoad = resolve;
          })
      )
      .mockRejectedValueOnce(new Error('handler error'))
      .mockRejectedValueOnce(new Error('retry error'));

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(mockListProviders).toHaveBeenCalledTimes(1));

    const eventHandler = mockOnEvent.mock.calls.find(
      (call) => call[0] === 'providers.changed'
    )?.[1];
    await act(async () => {
      eventHandler();
    });

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalledTimes(3);
      expect(mockToastError).toHaveBeenCalledWith('Failed to load providers');
      expect(container.textContent).toContain('Failed to load providers.');
      expect(container.textContent).toContain('Retry');
    });
    resolveInitialLoad!({ providers: [] });
  });

  it('keeps an open provider editor mounted through an event refresh retry', async () => {
    connectionState.value = 'connected';
    mockListProviders
      .mockResolvedValueOnce({ providers: [] })
      .mockRejectedValueOnce(new Error('handler error'))
      .mockResolvedValueOnce({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Add Provider'));
    fireEvent.click(screen.getByText('Add Provider'));
    const input = screen.getByTestId('add-modal-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'draft key' } });

    const eventHandler = mockOnEvent.mock.calls.find(
      (call) => call[0] === 'providers.changed'
    )?.[1];
    await act(async () => {
      eventHandler();
    });

    await waitFor(() => expect(mockListProviders).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('add-provider-modal')).toBeTruthy();
    expect((screen.getByTestId('add-modal-input') as HTMLInputElement).value).toBe('draft key');
  });

  it('keeps the add-provider modal mounted while refreshing after it adds a provider', async () => {
    connectionState.value = 'connected';
    mockListProviders.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Add Provider'));
    fireEvent.click(screen.getByText('Add Provider'));
    const input = screen.getByTestId('add-modal-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'oauth in progress' } });

    fireEvent.click(screen.getByTestId('add-modal-refresh'));
    expect(container.textContent).not.toContain('Loading providers...');

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Anthropic');
    });
    expect(screen.getByTestId('add-provider-modal')).toBeTruthy();
    expect((screen.getByTestId('add-modal-input') as HTMLInputElement).value).toBe(
      'oauth in progress'
    );
  });

  it('replaces the add dialog with the sign-in and closes it once signed in', async () => {
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic-codex', { authType: 'oauth' })],
    });
    render(<ProvidersSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /add provider/i }));
    fireEvent.click(screen.getByTestId('add-modal-sign-in'));

    expect(screen.queryByTestId('add-provider-modal')).toBeNull();
    expect(screen.getByTestId('oauth-provider-name').textContent).toBe('Codex');

    mockListProviderAuthStatus.mockResolvedValue({
      providers: [{ id: 'anthropic-codex', displayName: 'Codex', isAuthenticated: true }],
    });
    await waitFor(() => expect(screen.queryByTestId('oauth-modal')).toBeNull(), { timeout: 4000 });
  });

  it.each([
    ['done', () => mockToastSuccess, 'Codex authenticated successfully'],
    ['failed', () => mockToastError, 'Codex sign-in did not finish. Try again.'],
  ])('waits for this sign-in although another credential works: %s', async (end, toast, text) => {
    const status = (signIn: string) => ({
      providers: [{ id: 'anthropic-codex', displayName: 'Codex', isAuthenticated: true, signIn }],
    });
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic-codex', { authType: 'oauth' })],
    });
    mockListProviderAuthStatus.mockResolvedValue(status('waiting'));
    render(<ProvidersSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /add provider/i }));
    const before = mockListProviderAuthStatus.mock.calls.length;
    fireEvent.click(screen.getByTestId('add-modal-sign-in'));
    await waitFor(
      () => expect(mockListProviderAuthStatus.mock.calls.length).toBeGreaterThan(before),
      { timeout: 4000 }
    );
    expect(screen.getByTestId('oauth-modal')).toBeTruthy();

    mockListProviderAuthStatus.mockResolvedValue(status(end));
    await waitFor(() => expect(screen.queryByTestId('oauth-modal')).toBeNull(), { timeout: 4000 });
    expect(toast()).toHaveBeenCalledWith(text);
  });

  it('silently reconciles provider state after reconnecting', async () => {
    mockListProviders
      .mockResolvedValueOnce({
        providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
      })
      .mockResolvedValueOnce({
        providers: [createMockProvider('2', 'kimi', { displayName: 'Kimi' })],
      });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));
    fireEvent.click(screen.getByText('Add Provider'));
    const input = screen.getByTestId('add-modal-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'draft key' } });

    mockGetHubIfConnected.mockReturnValue(null);
    await act(async () => {
      connectionState.value = 'disconnected';
    });
    mockGetHubIfConnected.mockReturnValue({ onEvent: mockOnEvent });
    await act(async () => {
      connectionState.value = 'connected';
    });

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Kimi');
    });
    expect(screen.getByTestId('add-provider-modal')).toBeTruthy();
    expect((screen.getByTestId('add-modal-input') as HTMLInputElement).value).toBe('draft key');
  });

  it('reconciles after reconnecting when an event refresh exhausts its retry', async () => {
    connectionState.value = 'connected';
    mockListProviders
      .mockResolvedValueOnce({
        providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
      })
      .mockRejectedValueOnce(new Error('handler error'))
      .mockRejectedValueOnce(new Error('retry error'))
      .mockResolvedValueOnce({
        providers: [createMockProvider('2', 'kimi', { displayName: 'Kimi' })],
      });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    const eventHandler = mockOnEvent.mock.calls.find(
      (call) => call[0] === 'providers.changed'
    )?.[1];
    await act(async () => {
      eventHandler();
    });
    await waitFor(() => expect(mockListProviders).toHaveBeenCalledTimes(3));
    expect(mockToastError).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Failed to reload providers');

    mockGetHubIfConnected.mockReturnValue(null);
    await act(async () => {
      connectionState.value = 'disconnected';
    });
    mockGetHubIfConnected.mockReturnValue({ onEvent: mockOnEvent });
    await act(async () => {
      connectionState.value = 'connected';
    });

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalledTimes(4);
      expect(container.textContent).toContain('Kimi');
    });
    expect(container.textContent).not.toContain('Anthropic');
  });

  it('uses current OAuth state when an event refresh removes its provider', async () => {
    const provider = createMockProvider('1', 'anthropic-copilot', {
      displayName: 'Copilot',
      authType: 'oauth',
      available: false,
    });
    mockListProviders.mockResolvedValueOnce({ providers: [provider] });
    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        {
          id: 'anthropic-copilot',
          displayName: 'Copilot',
          isAuthenticated: false,
          method: 'oauth',
        },
      ],
    });
    mockLoginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com/oauth' });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Copilot'));
    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    fireEvent.click(screen.getByText('Login'));
    await waitFor(() => expect(screen.getByTestId('oauth-modal')).toBeTruthy());

    mockListProviders.mockResolvedValue({ providers: [] });
    const eventHandler = mockOnEvent.mock.calls
      .filter((call) => call[0] === 'providers.changed')
      .at(-1)?.[1];
    await act(async () => {
      eventHandler();
    });

    await waitFor(() => expect(screen.queryByTestId('oauth-modal')).toBeNull());
  });

  it('leaves opening the OAuth consent page to the user click in the modal', async () => {
    const openMock = vi.spyOn(window, 'open').mockImplementation(() => null);
    const provider = createMockProvider('1', 'anthropic-copilot', {
      displayName: 'Copilot',
      authType: 'oauth',
      available: false,
    });
    mockListProviders.mockResolvedValueOnce({ providers: [provider] });
    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        {
          id: 'anthropic-copilot',
          displayName: 'Copilot',
          isAuthenticated: false,
          method: 'oauth',
        },
      ],
    });
    mockLoginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com/oauth' });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Copilot'));
    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    fireEvent.click(screen.getByText('Login'));
    await waitFor(() => expect(screen.getByTestId('oauth-modal')).toBeTruthy());

    expect(openMock).not.toHaveBeenCalled();
    openMock.mockRestore();
  });

  it('shows keychain unavailable banner without DB fallback copy', async () => {
    globalStore.systemState.value = {
      credentialStore: {
        backend: 'keychain-unavailable',
        keychainAvailable: false,
        warning:
          'macOS Keychain is locked or unavailable. Run `security unlock-keychain`, launch HyperNeo from Desktop/Terminal with a GUI session, or configure credentials via environment variables.',
      },
    } as never;

    const { container } = render(<ProvidersSettings />);

    await waitFor(() => {
      expect(container.textContent).toContain('macOS Keychain unavailable');
      expect(container.textContent).toContain('security unlock-keychain');
      expect(container.textContent).toContain('environment variables');
      expect(container.textContent).not.toContain('database fallback');
      expect(container.textContent).not.toContain('local encrypted DB');
    });
  });

  it('does not show keychain banner for non-darwin database store', async () => {
    globalStore.systemState.value = {
      credentialStore: { backend: 'database', keychainAvailable: false },
    } as never;

    const { container } = render(<ProvidersSettings />);

    await waitFor(() => {
      expect(container.textContent).not.toContain('macOS Keychain unavailable');
    });
  });

  it('renders provider list with badges', async () => {
    const providers = [
      createMockProvider('1', 'anthropic', {
        displayName: 'Anthropic',
        healthStatus: 'healthy',
        available: true,
      }),
      createMockProvider('2', 'custom:lm', {
        displayName: 'LM Studio',
        kind: 'custom_endpoint',
        healthStatus: 'unhealthy',
      }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => {
      expect(container.textContent).toContain('Anthropic');
      expect(container.textContent).toContain('LM Studio');
      expect(container.textContent).toContain('Built-in');
      expect(container.textContent).toContain('Custom');
      expect(container.textContent).toContain('API Key');
    });
  });

  it('saves the selected harness through the OXAP operation', async () => {
    const provider = createMockProvider('1', 'anthropic-codex', { displayName: 'Codex' });
    mockListProviders.mockResolvedValue({
      providers: [{ ...provider, detectedHarnessExecutable: '/detected/codex' }],
    });
    mockRequest.mockImplementation(async (method: string) =>
      method === 'operation.invoke'
        ? { accepted: true }
        : {
            settings: {
              settings: {
                oxapHub: {
                  path: '/synthetic/oxap',
                  version: 'synthetic-version',
                  sha256: 'a'.repeat(64),
                },
              },
            },
          }
    );
    render(<ProvidersSettings />);
    fireEvent.click(await screen.findByText('Codex'));
    fireEvent.change(screen.getByLabelText('Client', { exact: true }), {
      target: { value: 'oxap-codex' },
    });
    expect(screen.getByText('OXAP is not installed')).toBeTruthy();
    const field = screen.getByLabelText('Codex CLI path') as HTMLInputElement;
    expect(field.placeholder).toBe('Absolute path to codex');
    expect(field.value).toBe('/detected/codex');
    fireEvent.input(field, {
      target: { value: '/synthetic/codex' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    await waitFor(() =>
      expect(mockRequest).toHaveBeenCalledWith(
        'operation.invoke',
        {
          name: 'oxap.settings.save',
          input: {
            providerId: 'anthropic-codex',
            harness: 'oxap-codex',
            settings: { executable: '/synthetic/codex' },
          },
        },
        { timeout: 300_000 }
      )
    );
    await waitFor(() => expect(screen.getByText('/synthetic/oxap')).toBeTruthy());
    expect(screen.getByText('synthetic-version')).toBeTruthy();
    expect(screen.getByText('a'.repeat(64))).toBeTruthy();
  });

  it('asks for the Copilot CLI path when Copilot runs on OXAP', async () => {
    const provider = createMockProvider('1', 'anthropic-copilot', { displayName: 'Copilot' });
    mockListProviders.mockResolvedValue({ providers: [provider] });
    mockRequest.mockResolvedValue({ accepted: true });
    render(<ProvidersSettings />);
    fireEvent.click(await screen.findByText('Copilot'));
    fireEvent.change(screen.getByLabelText('Client', { exact: true }), {
      target: { value: 'oxap-copilot' },
    });
    const field = screen.getByLabelText('Copilot CLI path') as HTMLInputElement;
    expect(field.placeholder).toBe('Absolute path to copilot');
    expect(screen.getByText('which copilot')).toBeTruthy();
  });

  it('edits a saved executable while Claude Code is the default and no key is set', async () => {
    const provider = createMockProvider('1', 'deepseek', {
      displayName: 'DeepSeek',
      configJson: JSON.stringify({ harnessSettings: { executable: '/synthetic/dsh' } }),
    });
    mockListProviders.mockResolvedValue({ providers: [provider] });
    mockRequest.mockResolvedValue({ accepted: true });
    render(<ProvidersSettings />);
    fireEvent.click(await screen.findByText('DeepSeek'));
    expect((screen.getByLabelText('Client', { exact: true }) as HTMLSelectElement).value).toBe(
      'sdk'
    );
    const executable = screen.getByLabelText('DeepSeek harness path') as HTMLInputElement;
    expect(executable.value).toBe('/synthetic/dsh');
    fireEvent.input(executable, { target: { value: '/synthetic/dsh-updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    await waitFor(() =>
      expect(mockRequest).toHaveBeenCalledWith(
        'operation.invoke',
        {
          name: 'oxap.settings.save',
          input: {
            providerId: 'deepseek',
            harness: 'sdk',
            settings: { executable: '/synthetic/dsh-updated' },
          },
        },
        { timeout: 300_000 }
      )
    );
  });

  it('expands provider row on click', async () => {
    const providers = [
      createMockProvider('1', 'anthropic', { displayName: 'Anthropic', authType: 'api_key' }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    expect(container.textContent).not.toContain('Authentication');

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);

    await waitFor(() => {
      expect(container.textContent).toContain('Authentication');
      expect(container.textContent).toContain('Health');
    });
  });

  it('toggles provider enabled state', async () => {
    const providers = [
      createMockProvider('1', 'anthropic', { displayName: 'Anthropic', isEnabled: true }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });
    mockUpdateProvider.mockResolvedValue({ success: true, provider: providers[0] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    const toggle = container.querySelector('[role="switch"]');
    if (toggle) fireEvent.click(toggle);

    await waitFor(() => {
      expect(mockUpdateProvider).toHaveBeenCalledWith('1', { isEnabled: false }, undefined);
    });
  });

  it('links the provider default explanation to Sessions & Clients', async () => {
    render(<ProvidersSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sessions & Clients' }));
    expect(mockNavigateToSettings).toHaveBeenCalledWith('harness');
  });

  it('sets provider as default', async () => {
    const providers = [
      createMockProvider('1', 'anthropic', { displayName: 'Anthropic', isDefault: false }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });
    mockSetDefaultProvider.mockResolvedValue({ success: true });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    const starButton = screen.getByRole('button', { name: 'Set Anthropic as default provider' });
    if (starButton) fireEvent.click(starButton);

    await waitFor(() => {
      expect(mockSetDefaultProvider).toHaveBeenCalledWith('1');
    });
  });

  it('deletes provider after confirm', async () => {
    const providers = [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });
    mockDeleteProvider.mockResolvedValue({ success: true });
    vi.stubGlobal('confirm', () => true);

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Delete'));

    const deleteButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Delete')
    );
    if (deleteButton) fireEvent.click(deleteButton);

    await waitFor(() => {
      expect(mockDeleteProvider).toHaveBeenCalledWith('1');
    });

    vi.unstubAllGlobals();
  });

  it('tests provider connection', async () => {
    const providers = [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });
    mockTestProvider.mockResolvedValue({ healthy: true });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Test connection'));

    const testButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Test connection')
    );
    if (testButton) fireEvent.click(testButton);

    await waitFor(() => {
      expect(mockTestProvider).toHaveBeenCalledWith('1');
    });
  });

  it('adopts fresh server kimi region on reload', async () => {
    const kimiWithRegion = (region: string) =>
      createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({ region }),
      });
    mockListProviders.mockResolvedValue({ providers: [kimiWithRegion('china')] });
    mockTestProvider.mockResolvedValue({ healthy: true });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Kimi'));
    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    await waitFor(() => {
      expect((container.querySelector('#kimi-region-k1') as HTMLSelectElement).value).toBe('china');
    });

    mockListProviders.mockResolvedValue({ providers: [kimiWithRegion('global')] });
    fireEvent.click(screen.getByText('Test connection'));

    await waitFor(() => {
      expect((container.querySelector('#kimi-region-k1') as HTMLSelectElement).value).toBe(
        'global'
      );
    });
  });

  it('preserves an unsaved kimi region selection across reload', async () => {
    const kimi = createMockProvider('k1', 'kimi', {
      displayName: 'Kimi',
      configJson: JSON.stringify({ region: 'china' }),
    });
    mockListProviders.mockResolvedValue({ providers: [kimi] });
    mockTestProvider.mockResolvedValue({ healthy: true });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Kimi'));
    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    const regionSelect = () => container.querySelector('#kimi-region-k1') as HTMLSelectElement;
    await waitFor(() => expect(regionSelect().value).toBe('china'));

    fireEvent.change(regionSelect(), { target: { value: 'global' } });
    expect(regionSelect().value).toBe('global');

    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('a1', 'anthropic', { displayName: 'Anthropic' }), kimi],
    });
    fireEvent.click(screen.getByText('Test connection'));

    await waitFor(() => expect(container.textContent).toContain('Anthropic'));
    await waitFor(() => expect(regionSelect().value).toBe('global'));
  });

  it('drops stale kimi region state when the row is absent from a reload', async () => {
    mockListProviders.mockResolvedValue({
      providers: [
        createMockProvider('k1', 'kimi', {
          displayName: 'Kimi',
          configJson: JSON.stringify({ region: 'china' }),
        }),
      ],
    });
    mockTestProvider.mockResolvedValue({ healthy: true });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Kimi'));
    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    await waitFor(() => {
      expect((container.querySelector('#kimi-region-k1') as HTMLSelectElement).value).toBe('china');
    });

    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('a1', 'anthropic', { displayName: 'Anthropic' })],
    });
    fireEvent.click(screen.getByText('Test connection'));
    await waitFor(() => {
      expect(container.textContent).toContain('Anthropic');
      expect(container.querySelector('#kimi-region-k1')).toBeNull();
    });

    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    await waitFor(() => expect(screen.getByText('Test connection')).toBeTruthy());

    mockListProviders.mockResolvedValue({
      providers: [
        createMockProvider('k1', 'kimi', {
          displayName: 'Kimi',
          configJson: JSON.stringify({ region: 'global' }),
        }),
      ],
    });
    fireEvent.click(screen.getByText('Test connection'));
    await waitFor(() => expect(container.textContent).toContain('Kimi'));
    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    await waitFor(() => {
      expect((container.querySelector('#kimi-region-k1') as HTMLSelectElement).value).toBe(
        'global'
      );
    });
  });

  it('treats a saved kimi region as synchronized when reload returns a newer server value', async () => {
    const kimiWithRegion = (region: string) =>
      createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({ region }),
      });
    mockListProviders.mockResolvedValue({ providers: [kimiWithRegion('china')] });
    mockUpdateProvider.mockResolvedValue({ success: true, provider: kimiWithRegion('china') });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Kimi'));
    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    const regionSelect = () => container.querySelector('#kimi-region-k1') as HTMLSelectElement;
    await waitFor(() => expect(regionSelect().value).toBe('china'));

    fireEvent.change(regionSelect(), { target: { value: 'global' } });
    mockListProviders.mockResolvedValue({ providers: [kimiWithRegion('china')] });
    fireEvent.click(screen.getByText('Save'));

    await waitFor(() => {
      expect(mockUpdateProvider).toHaveBeenCalledWith(
        'k1',
        { configJson: JSON.stringify({ region: 'global' }) },
        undefined
      );
    });
    await waitFor(() => expect(regionSelect().value).toBe('china'));
  });

  it('preserves stored config fields when saving a kimi region change', async () => {
    const kimi = createMockProvider('k1', 'kimi', {
      displayName: 'Kimi',
      configJson: JSON.stringify({
        region: 'china',
        models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
      }),
    });
    mockListProviders.mockResolvedValue({ providers: [kimi] });
    mockUpdateProvider.mockResolvedValue({ success: true, provider: kimi });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Kimi'));
    fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
    const regionSelect = () => container.querySelector('#kimi-region-k1') as HTMLSelectElement;
    await waitFor(() => expect(regionSelect().value).toBe('china'));

    fireEvent.change(regionSelect(), { target: { value: 'global' } });
    fireEvent.click(screen.getByText('Save'));

    await waitFor(() => {
      expect(mockUpdateProvider).toHaveBeenCalledTimes(1);
      const [calledId, params] = mockUpdateProvider.mock.calls[0];
      expect(calledId).toBe('k1');
      expect(JSON.parse(params.configJson)).toEqual({
        region: 'global',
        models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
      });
    });
  });

  it('ignores an out-of-order reload that started before a kimi save', async () => {
    type ProviderList = { providers: (ProviderRecord & { available: boolean })[] };
    const listFor = (region: string): ProviderList => ({
      providers: [
        createMockProvider('k1', 'kimi', {
          displayName: 'Kimi',
          configJson: JSON.stringify({ region }),
        }),
        createMockProvider('a1', 'anthropic', { displayName: 'Anthropic' }),
      ],
    });
    let listCall = 0;
    let releaseStaleLoad: (value: ProviderList) => void;
    const staleLoad = new Promise<ProviderList>((resolve) => {
      releaseStaleLoad = resolve;
    });
    mockListProviders.mockImplementation(() => {
      listCall += 1;
      if (listCall === 2) return staleLoad;
      return Promise.resolve(listFor(listCall === 1 ? 'china' : 'global'));
    });
    let releaseSave: () => void;
    const saveUpdate = new Promise<{ success: boolean }>((resolve) => {
      releaseSave = () => resolve({ success: true });
    });
    mockUpdateProvider.mockImplementation(() => saveUpdate);
    let releaseTest: () => void;
    const testProbe = new Promise<{ healthy: boolean }>((resolve) => {
      releaseTest = () => resolve({ healthy: true });
    });
    mockTestProvider.mockImplementation(() => testProbe);

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Kimi'));
    const rowHeaders = () =>
      Array.from(container.querySelectorAll<HTMLDivElement>('div[class*="cursor-pointer"]'));
    fireEvent.click(rowHeaders()[0]);
    const regionSelect = () => container.querySelector('#kimi-region-k1') as HTMLSelectElement;
    await waitFor(() => expect(regionSelect().value).toBe('china'));
    fireEvent.change(regionSelect(), { target: { value: 'global' } });

    fireEvent.click(screen.getByText('Save'));
    fireEvent.click(rowHeaders()[1]);
    await waitFor(() => expect(screen.getByText('Test connection')).toBeTruthy());
    fireEvent.click(screen.getByText('Test connection'));

    releaseTest!();
    await waitFor(() => expect(mockListProviders).toHaveBeenCalledTimes(2));
    releaseSave!();
    await waitFor(() => expect(mockListProviders).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(rowHeaders().length).toBeGreaterThan(0));
    fireEvent.click(rowHeaders()[0]);
    await waitFor(() => expect(regionSelect().value).toBe('global'));

    releaseStaleLoad!(listFor('china'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await waitFor(() => expect(regionSelect().value).toBe('global'));
    const saveButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save')
    ) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
  });

  it('updates API key for provider', async () => {
    const providers = [
      createMockProvider('1', 'anthropic', { displayName: 'Anthropic', authType: 'api_key' }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });
    mockUpdateProvider.mockResolvedValue({ success: true, provider: providers[0] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Set key'));

    const input = container.querySelector('input[type="password"]') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'sk-test' } });

    const setKeyButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Set key')
    );
    if (setKeyButton) fireEvent.click(setKeyButton);

    await waitFor(() => {
      expect(mockUpdateProvider).toHaveBeenCalledWith('1', {}, { apiKey: 'sk-test' });
    });
  });

  it('shows OAuth login button for unauthenticated OAuth provider', async () => {
    const providers = [
      createMockProvider('1', 'anthropic-copilot', {
        displayName: 'Copilot',
        authType: 'oauth',
        available: false,
      }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        {
          id: 'anthropic-copilot',
          displayName: 'Copilot',
          isAuthenticated: false,
          method: 'oauth',
        },
      ],
    });
    mockLoginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com/oauth' });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Copilot'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Login'));

    const loginButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Login')
    );
    if (loginButton) fireEvent.click(loginButton);

    await waitFor(() => {
      expect(mockLoginProvider).toHaveBeenCalledWith('anthropic-copilot');
    });
  });

  it('shows the signed-in Claude account on the Anthropic provider row', async () => {
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { authType: 'oauth', available: true })],
    });
    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        {
          id: 'anthropic',
          displayName: 'Anthropic',
          isAuthenticated: true,
          method: 'oauth',
          credentialSource: 'hyperneo',
          user: { email: 'replacement@example.test' },
        },
      ],
    });

    render(<ProvidersSettings />);

    expect(await screen.findByText('Signed in as replacement@example.test')).toBeTruthy();
    expect(screen.getByText('Credential source: HyperNeo')).toBeTruthy();
  });

  it('shows OAuth logout button for authenticated OAuth provider', async () => {
    const providers = [
      createMockProvider('1', 'anthropic-copilot', {
        displayName: 'Copilot',
        authType: 'oauth',
        available: true,
      }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        { id: 'anthropic-copilot', displayName: 'Copilot', isAuthenticated: true, method: 'oauth' },
      ],
    });
    mockLogoutProvider.mockResolvedValue({ success: true });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Copilot'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Logout'));

    const logoutButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Logout')
    );
    if (logoutButton) fireEvent.click(logoutButton);

    await waitFor(() => {
      expect(mockLogoutProvider).toHaveBeenCalledWith('anthropic-copilot');
    });
  });

  it('shows success toast on full logout (no warning field)', async () => {
    const providers = [
      createMockProvider('1', 'anthropic-copilot', {
        displayName: 'Copilot',
        authType: 'oauth',
        available: true,
      }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        { id: 'anthropic-copilot', displayName: 'Copilot', isAuthenticated: true, method: 'oauth' },
      ],
    });
    mockLogoutProvider.mockResolvedValue({ success: true });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Copilot'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Logout'));

    const logoutButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Logout')
    );
    if (logoutButton) fireEvent.click(logoutButton);

    await waitFor(() => {
      expect(mockLogoutProvider).toHaveBeenCalledWith('anthropic-copilot');
      expect(mockToastSuccess).toHaveBeenCalledTimes(1);
      expect(mockToastSuccess).toHaveBeenCalledWith('Logged out from Copilot');
      expect(mockToastWarning).not.toHaveBeenCalled();
    });
  });

  it('opens Add Provider modal when button clicked', async () => {
    mockListProviders.mockResolvedValue({ providers: [] });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container, getByTestId } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Add Provider'));

    const addButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Add Provider')
    );
    if (addButton) fireEvent.click(addButton);

    await waitFor(() => {
      expect(getByTestId('add-provider-modal')).toBeTruthy();
    });
  });

  it('shows refresh needed badge when auth status indicates it', async () => {
    const providers = [
      createMockProvider('1', 'openai', {
        displayName: 'OpenAI',
        authType: 'oauth',
        available: true,
      }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        {
          id: 'openai',
          displayName: 'OpenAI',
          isAuthenticated: true,
          method: 'oauth',
          needsRefresh: true,
        },
      ],
    });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => {
      expect(container.textContent).toContain('Refresh Needed');
    });
  });

  it('shows error toast when listProviders fails', async () => {
    mockListProviders.mockRejectedValue(new Error('Provider registry corrupt'));
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Failed to load providers');
      expect(container.textContent).toContain('Failed to load providers.');
      expect(container.textContent).toContain('The load failed. Try again in a moment.');
      expect(container.textContent).toContain('Retry');
      expect(container.textContent).not.toContain('No providers configured.');
      expect(container.textContent).not.toContain('Could not reach the HyperNeo daemon');
    });
  });

  it('shows durable error state with Retry instead of the empty state when the daemon never connects', async () => {
    mockOnConnected.mockRejectedValue(new ConnectionTimeoutError(10000));
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Failed to load providers');
      expect(container.textContent).toContain('Failed to load providers.');
      expect(container.textContent).toContain('Could not reach the HyperNeo daemon');
      expect(container.textContent).toContain('Retry');
    });
    expect(mockListProviders).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('No providers configured.');
    expect(container.textContent).not.toContain('Anthropic');
  });

  it('holds the initial fetch until the connection gate resolves', async () => {
    let resolveConnect: () => void;
    mockOnConnected.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveConnect = resolve;
        })
    );
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockListProviders).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Loading providers...');

    resolveConnect!();
    await waitFor(() => {
      expect(container.textContent).toContain('Anthropic');
    });
    expect(mockListProviders).toHaveBeenCalledTimes(1);
  });

  it('refetches after a later successful connect once the gated load failed', async () => {
    mockOnConnected.mockRejectedValueOnce(new ConnectionTimeoutError(10000));
    mockOnConnected.mockResolvedValueOnce(undefined);
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Failed to load providers');
      expect(container.textContent).toContain('Retry');
    });
    expect(mockListProviders).not.toHaveBeenCalled();

    connectionState.value = 'connected';

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('Anthropic');
    });
  });

  it('retries the load and restarts the connection when Retry is clicked', async () => {
    mockOnConnected.mockRejectedValueOnce(new ConnectionTimeoutError(10000));
    mockOnConnected.mockResolvedValue(undefined);
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => {
      expect(container.textContent).toContain('Retry');
    });

    fireEvent.click(screen.getByText('Retry'));

    await waitFor(() => {
      expect(container.textContent).toContain('Anthropic');
    });
    expect(mockReconnect).toHaveBeenCalledTimes(1);
    expect(mockOnConnected).toHaveBeenCalledTimes(2);
    expect(mockListProviders).toHaveBeenCalledTimes(1);
  });

  it('does not restart a healthy connection when Retry is clicked', async () => {
    mockOnConnected.mockResolvedValue(undefined);
    mockIsConnected.mockReturnValue(true);
    mockListProviders.mockRejectedValueOnce(new Error('handler error')).mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => {
      expect(container.textContent).toContain('Retry');
    });

    fireEvent.click(screen.getByText('Retry'));

    await waitFor(() => {
      expect(container.textContent).toContain('Anthropic');
    });
    expect(mockReconnect).not.toHaveBeenCalled();
  });

  it('auto-retries once when the load fails while connected', async () => {
    connectionState.value = 'connected';
    mockOnConnected.mockResolvedValue(undefined);
    mockListProviders.mockRejectedValueOnce(new Error('handler error')).mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);

    await waitFor(() => {
      expect(container.textContent).toContain('Anthropic');
      expect(container.textContent).not.toContain('Retry');
    });
    expect(mockListProviders).toHaveBeenCalledTimes(2);
  });

  it('limits the auto-retry to one attempt while the failure persists', async () => {
    connectionState.value = 'connected';
    mockOnConnected.mockResolvedValue(undefined);
    mockListProviders.mockRejectedValue(new Error('handler error'));
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Retry');
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(mockListProviders).toHaveBeenCalledTimes(2);
  });

  it('shows a compact error banner over the stale list when a reload fails', async () => {
    mockOnConnected.mockResolvedValue(undefined);
    mockListProviders
      .mockResolvedValueOnce({
        providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
      })
      .mockRejectedValueOnce(new Error('handler error'));
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });
    mockUpdateProvider.mockResolvedValue({ success: true });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Anthropic'));

    const toggle = container.querySelector('[role="switch"]');
    if (toggle) fireEvent.click(toggle);

    await waitFor(() => {
      expect(container.textContent).toContain(
        'Failed to reload providers — showing cached providers.'
      );
      expect(container.textContent).toContain('Retry');
      expect(container.textContent).toContain('Anthropic');
    });
    expect(container.textContent).not.toContain('The load failed. Try again in a moment.');
  });

  it('explains session expiry when mounted with reason=session_expired and clears it after recovery', async () => {
    vi.stubGlobal('location', {
      href: 'http://localhost/settings?tab=providers&reason=session_expired',
      search: '?tab=providers&reason=session_expired',
      pathname: '/settings',
    });
    mockOnConnected.mockRejectedValueOnce(new ConnectionTimeoutError(10000));
    mockOnConnected.mockResolvedValue(undefined);
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);

    await waitFor(() => {
      expect(container.textContent).toContain('Your session expired.');
      expect(container.textContent).toContain('Re-authenticate, then retry');
    });
    expect(mockListProviders).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Retry'));

    await waitFor(() => {
      expect(container.textContent).toContain('Anthropic');
    });
    expect(container.textContent).not.toContain('Your session expired.');
    expect(container.textContent).not.toContain('Retry');
  });

  it('abandons the gated load when unmounted before the connection resolves', async () => {
    let resolveConnect: () => void;
    mockOnConnected.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveConnect = resolve;
        })
    );
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { unmount } = render(<ProvidersSettings />);
    unmount();

    resolveConnect!();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(mockListProviders).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('shows warning toast when auth status fails', async () => {
    mockListProviders.mockResolvedValue({
      providers: [createMockProvider('1', 'anthropic', { displayName: 'Anthropic' })],
    });
    mockListProviderAuthStatus.mockRejectedValue(new Error('Auth timeout'));

    render(<ProvidersSettings />);
    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith(
        'Auth status unavailable — showing cached state'
      );
    });
  });

  it('preserves cached auth status when an event refresh cannot reload it', async () => {
    mockListProviders.mockResolvedValue({
      providers: [
        createMockProvider('1', 'openai', {
          displayName: 'OpenAI',
          authType: 'oauth',
          available: true,
        }),
      ],
    });
    mockListProviderAuthStatus
      .mockResolvedValueOnce({
        providers: [
          {
            id: 'openai',
            displayName: 'OpenAI',
            isAuthenticated: true,
            method: 'oauth',
            needsRefresh: true,
          },
        ],
      })
      .mockRejectedValueOnce(new Error('Auth timeout'));

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Refresh Needed'));

    const eventHandler = mockOnEvent.mock.calls.find(
      (call) => call[0] === 'providers.changed'
    )?.[1];
    await act(async () => {
      eventHandler();
    });

    await waitFor(() => {
      expect(mockListProviderAuthStatus).toHaveBeenCalledTimes(2);
      expect(mockToastWarning).toHaveBeenCalledWith(
        'Auth status unavailable — showing cached state'
      );
    });
    expect(container.textContent).toContain('Refresh Needed');
  });

  it('opens EditorModal when custom endpoint edit is clicked', async () => {
    const providers = [
      createMockProvider('1', 'custom:lm', {
        displayName: 'LM Studio',
        kind: 'custom_endpoint',
        baseUrl: 'http://localhost:1234/v1',
        customEndpointConfigJson: JSON.stringify({
          id: 'lm',
          type: 'openai-chat',
          name: 'LM Studio',
          baseUrl: 'http://localhost:1234/v1',
          models: [{ id: 'qwen' }],
        }),
      }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({ providers: [] });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('LM Studio'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Edit'));

    const editButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edit')
    );
    if (editButton) fireEvent.click(editButton);

    await waitFor(() => {
      expect(screen.getByTestId('editor-modal')).toBeTruthy();
    });
  });

  it('applies only the latest load when overlapping reloads resolve out of order', async () => {
    vi.useFakeTimers();
    const copilot = createMockProvider('1', 'anthropic-copilot', {
      displayName: 'Copilot',
      authType: 'oauth',
      available: false,
    });
    const pendingResolvers: Array<(value: { providers: ProviderRecord[] }) => void> = [];
    mockListProviders.mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingResolvers.push(resolve);
        })
    );
    mockListProviders.mockResolvedValueOnce({ providers: [copilot] });
    mockListProviderAuthStatus
      .mockResolvedValueOnce({
        providers: [
          {
            id: 'anthropic-copilot',
            displayName: 'Copilot',
            isAuthenticated: false,
            method: 'oauth',
          },
        ],
      })
      .mockResolvedValue({
        providers: [
          {
            id: 'anthropic-copilot',
            displayName: 'Copilot',
            isAuthenticated: true,
            method: 'oauth',
          },
        ],
      });
    mockLoginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com/oauth' });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Copilot'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Login'));

    const loginButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Login')
    );
    if (loginButton) fireEvent.click(loginButton);

    await waitFor(() => {
      expect(screen.getByTestId('oauth-modal')).toBeTruthy();
    });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 30; i++) {
        await Promise.resolve();
      }
    };
    for (let round = 0; round < 3; round++) {
      vi.advanceTimersByTime(2000);
      await flushMicrotasks();
    }

    expect(mockListProviders.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(pendingResolvers.length).toBeGreaterThanOrEqual(2);

    pendingResolvers[pendingResolvers.length - 1]!({
      providers: [createMockProvider('2', 'openai', { displayName: 'OpenAI' })],
    });
    await waitFor(() => {
      expect(container.textContent).toContain('OpenAI');
    });

    pendingResolvers[0]!({
      providers: [copilot],
    });
    await waitFor(() => {
      expect(container.textContent).toContain('OpenAI');
    });
    expect(container.textContent).not.toContain('Copilot');
  });

  it('polls auth status and closes OAuth modal on authentication', async () => {
    vi.useFakeTimers();
    const providers = [
      createMockProvider('1', 'anthropic-copilot', {
        displayName: 'Copilot',
        authType: 'oauth',
        available: false,
      }),
    ];
    mockListProviders.mockResolvedValue({ providers });
    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        {
          id: 'anthropic-copilot',
          displayName: 'Copilot',
          isAuthenticated: false,
          method: 'oauth',
        },
      ],
    });
    mockLoginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com/oauth' });

    const { container } = render(<ProvidersSettings />);
    await waitFor(() => expect(container.textContent).toContain('Copilot'));

    const row = container.querySelector('[class*="cursor-pointer"]');
    if (row) fireEvent.click(row);
    await waitFor(() => expect(container.textContent).toContain('Login'));

    const loginButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Login')
    );
    if (loginButton) fireEvent.click(loginButton);

    await waitFor(() => {
      expect(screen.getByTestId('oauth-modal')).toBeTruthy();
    });

    mockListProviderAuthStatus.mockResolvedValue({
      providers: [
        { id: 'anthropic-copilot', displayName: 'Copilot', isAuthenticated: true, method: 'oauth' },
      ],
    });

    vi.advanceTimersByTime(2500);

    await waitFor(() => {
      expect(screen.queryByTestId('oauth-modal')).toBeNull();
    });

    vi.useRealTimers();
  });

  describe('visible models panel', () => {
    const expandFirstProvider = async (container: Element) => {
      fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);
      await waitFor(() => expect(screen.getByText('Fetch models')).toBeTruthy());
      return screen.getByTestId('visible-models-panel')!;
    };

    it('shows the OpenRouter allowlist beside visible models without writing on open', async () => {
      const provider = createMockProvider('or1', 'openrouter', { displayName: 'OpenRouter' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('OpenRouter'));
      await expandFirstProvider(container);
      expect(screen.getByLabelText('OpenRouter allowlist')).toBeTruthy();
      expect(container.textContent).toContain('No allowlist restriction');
      expect(mockUpdateProvider).not.toHaveBeenCalled();
      expect(mockUpdateGlobalSettings).not.toHaveBeenCalled();
    });

    it('shows the saved intersection and saves the allowlist without changing curation', async () => {
      globalStore.settings.value = {
        settingSources: ['user', 'project', 'local'],
        providerModelAllowlists: { openrouter: ['vendor/a', 'vendor/b'], kimi: ['kimi/a'] },
      };
      const provider = createMockProvider('or1', 'openrouter', {
        displayName: 'OpenRouter',
        configJson: JSON.stringify({ models: [{ id: 'vendor/b' }, { id: 'vendor/c' }] }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('OpenRouter'));
      await expandFirstProvider(container);
      expect(container.textContent).toContain('Saved models on both lists (1): vendor/b');
      expect(mockUpdateGlobalSettings).not.toHaveBeenCalled();
      fireEvent.input(screen.getByLabelText('OpenRouter allowlist'), {
        target: { value: 'vendor/c\nvendor/c' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save OpenRouter allowlist' }));
      await waitFor(() =>
        expect(mockUpdateGlobalSettings).toHaveBeenCalledWith({
          providerModelAllowlists: { openrouter: ['vendor/c'], kimi: ['kimi/a'] },
        })
      );
      expect(mockUpdateProvider).not.toHaveBeenCalled();
    });

    it('fetches remote candidates and renders them merged with stored curation', async () => {
      const provider = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3', name: 'Kimi K3' }, { id: 'kimi-k4' }],
      });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      const panel = await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));

      await waitFor(() => {
        expect(mockListProviderRemoteModels).toHaveBeenCalledWith('k1', { force: true });
      });
      await waitFor(() => {
        expect(panel.textContent).toContain('kimi-k3');
        expect(panel.textContent).toContain('kimi-k4');
      });
      expect(panel.textContent).toContain('Kimi K3');
      expect(panel.textContent).toContain('2 of 2 selected.');
      expect(mockListAvailableModels).not.toHaveBeenCalled();
      const boxes = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(boxes.length).toBe(2);
      for (const box of boxes) {
        expect(box.checked).toBe(true);
        expect(box.disabled).toBe(false);
      }
      expect(mockUpdateProvider).not.toHaveBeenCalled();
    });

    it('seeds checkbox checks from the stored curation', async () => {
      const provider = createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({
          region: 'china',
          models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
        }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      const panel = await expandFirstProvider(container);

      const preFetchBoxes = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(preFetchBoxes.length).toBe(1);
      expect(preFetchBoxes[0].checked).toBe(true);

      fireEvent.click(screen.getByText('Fetch models'));

      await waitFor(() => expect(panel.textContent).toContain('1 of 2 visible.'));
      const boxes = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(boxes.length).toBe(2);
      expect(boxes[0].checked).toBe(true);
      expect(boxes[1].checked).toBe(false);
      for (const box of boxes) {
        expect(box.disabled).toBe(false);
      }
      expect(mockUpdateProvider).not.toHaveBeenCalled();
    });

    it('treats an explicitly empty stored curation as no visible models', async () => {
      const provider = createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({ models: [] }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      const panel = await expandFirstProvider(container);

      expect(panel.textContent).toContain('No visible models curated.');

      fireEvent.click(screen.getByText('Fetch models'));

      await waitFor(() => expect(panel.textContent).toContain('0 of 2 visible.'));
      const boxes = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      for (const box of boxes) {
        expect(box.checked).toBe(false);
      }
    });

    it('renders the fetch error without leaving the panel', async () => {
      const provider = createMockProvider('g1', 'glm', { displayName: 'GLM' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockRejectedValue(new Error('Z.ai API key not configured'));

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('GLM'));
      const panel = await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));

      await waitFor(() => expect(panel.textContent).toContain('Z.ai API key not configured'));
      expect(panel.textContent).toContain('No stored curation to display.');
      expect(screen.getByText('Fetch models')).toBeTruthy();
    });

    it('keeps stored curation visible when remote listing fails', async () => {
      const provider = createMockProvider('1', 'anthropic-copilot', {
        displayName: 'OpenAI Copilot',
        configJson: JSON.stringify({
          models: [
            { id: 'o3-mini', name: 'o3 mini' },
            { id: 'o1', name: 'o1' },
          ],
        }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockRejectedValue(
        new Error('anthropic-copilot does not support remote model listing')
      );

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('OpenAI Copilot'));
      const panel = await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));

      await waitFor(() =>
        expect(panel.textContent).toContain(
          'anthropic-copilot does not support remote model listing'
        )
      );
      expect(panel.textContent).not.toContain('No curation stored');
      expect(panel.textContent).toContain('o3-mini');
      expect(panel.textContent).toContain('o1');
    });

    it('clears fetched candidates when the provider configuration changes', async () => {
      const provider = createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({ region: 'china' }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({ models: [{ id: 'kimi-k3' }] });
      mockTestProvider.mockResolvedValue({ healthy: true });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      const panel = await expandFirstProvider(container);
      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() => expect(panel.textContent).toContain('kimi-k3'));

      mockListProviders.mockResolvedValue({
        providers: [
          createMockProvider('k1', 'kimi', {
            displayName: 'Kimi',
            configJson: JSON.stringify({ region: 'global' }),
          }),
        ],
      });
      fireEvent.click(screen.getByText('Test connection'));

      await waitFor(() => {
        expect(container.textContent).toContain('Kimi');
        expect(screen.getByTestId('visible-models-panel')!.textContent).not.toContain('kimi-k3');
      });
    });

    it('hides the panel for custom endpoint providers', async () => {
      const provider = createMockProvider('1', 'custom:lm', {
        displayName: 'LM Studio',
        kind: 'custom_endpoint',
        baseUrl: 'http://localhost:1234/v1',
        customEndpointConfigJson: JSON.stringify({
          id: 'lm',
          type: 'openai-chat',
          name: 'LM Studio',
          baseUrl: 'http://localhost:1234/v1',
          models: [{ id: 'qwen' }],
        }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('LM Studio'));
      fireEvent.click(container.querySelector('[class*="cursor-pointer"]')!);

      await waitFor(() => expect(container.textContent).toContain('Authentication'));
      expect(screen.queryByTestId('visible-models-panel')).toBeNull();
      expect(screen.queryByText('Fetch models')).toBeNull();
    });

    it('saves the checked subset and triggers a curation-filtered refresh', async () => {
      const provider = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3', name: 'Kimi K3' }, { id: 'kimi-k4' }],
      });
      mockUpdateProvider.mockResolvedValue({ success: true, provider });
      mockRequest.mockResolvedValue({ models: [{ id: 'kimi-k3', provider: 'kimi' }] });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      const panel = await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() => expect(panel.textContent).toContain('kimi-k4'));

      const boxes = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      fireEvent.click(boxes[1]);

      fireEvent.click(screen.getByText('Save curation'));

      await waitFor(() => {
        expect(mockUpdateProvider).toHaveBeenCalledWith(
          'k1',
          { configJson: expect.stringContaining('"models"') },
          undefined
        );
      });
      const [_, params] = mockUpdateProvider.mock.calls[0] as [string, { configJson: string }];
      expect(JSON.parse(params.configJson).models).toEqual([{ id: 'kimi-k3', name: 'Kimi K3' }]);
      expect(mockRequest).toHaveBeenCalledWith(
        'models.list',
        {},
        { timeout: MODEL_LIST_REQUEST_TIMEOUT_MS }
      );
      expect(mockToastWarning).not.toHaveBeenCalled();
    });

    it('warns when the refreshed model list does not match the saved subset', async () => {
      const provider = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });
      mockUpdateProvider.mockResolvedValue({ success: true, provider });
      mockRequest.mockResolvedValue({ models: [{ id: 'kimi-k4', provider: 'kimi' }] });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() =>
        expect(screen.getByTestId('visible-models-panel').textContent).toContain('kimi-k4')
      );

      const boxes = screen
        .getByTestId('visible-models-panel')
        .querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      fireEvent.click(boxes[1]);

      fireEvent.click(screen.getByText('Save curation'));

      await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
      expect(mockToastWarning).toHaveBeenCalledWith(expect.stringContaining('does not match yet'));
    });

    it('shows a confirm and persists an empty curation when saving an empty selection', async () => {
      const provider = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });
      mockUpdateProvider.mockResolvedValue({ success: true, provider });
      vi.stubGlobal('confirm', () => true);

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      const panel = await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() => expect(panel.textContent).toContain('kimi-k4'));

      const boxes = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      fireEvent.click(boxes[0]);
      fireEvent.click(boxes[1]);

      fireEvent.click(screen.getByText('Save curation'));

      await waitFor(() => {
        expect(mockUpdateProvider).toHaveBeenCalledWith(
          'k1',
          { configJson: expect.stringContaining('"models"') },
          undefined
        );
      });
      const [_, params] = mockUpdateProvider.mock.calls[0] as [string, { configJson: string }];
      expect(JSON.parse(params.configJson).models).toEqual([]);
      expect(mockRequest).toHaveBeenCalledWith(
        'models.list',
        {},
        { timeout: MODEL_LIST_REQUEST_TIMEOUT_MS }
      );
    });

    it('picker reflects the new subset after save', async () => {
      const provider = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });
      mockUpdateProvider.mockResolvedValue({ success: true, provider });
      mockRequest.mockResolvedValue({ models: [{ id: 'kimi-k3', provider: 'kimi' }] });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      const panel = await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() => expect(panel.textContent).toContain('kimi-k4'));

      const boxes = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      fireEvent.click(boxes[1]);

      mockListProviders.mockResolvedValue({
        providers: [
          createMockProvider('k1', 'kimi', {
            displayName: 'Kimi',
            configJson: JSON.stringify({ models: [{ id: 'kimi-k3' }] }),
          }),
        ],
      });

      fireEvent.click(screen.getByText('Save curation'));

      await waitFor(() => expect(mockListProviders).toHaveBeenCalledTimes(2), { timeout: 5000 });
      await waitFor(
        () => {
          expect(screen.getByTestId('visible-models-panel').textContent).toContain(
            '1 of 1 visible.'
          );
        },
        { timeout: 5000 }
      );
      const updatedPanel = screen.getByTestId('visible-models-panel');
      expect(updatedPanel.textContent).toContain('kimi-k3');
      expect(updatedPanel.textContent).not.toContain('kimi-k4');
    });

    it('keeps the save successful when the post-save refresh fails', async () => {
      const provider = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });
      mockUpdateProvider.mockResolvedValue({ success: true, provider });
      mockRequest.mockRejectedValue(new Error('refresh timed out'));

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() =>
        expect(screen.getByTestId('visible-models-panel').textContent).toContain('kimi-k4')
      );

      const boxes = screen
        .getByTestId('visible-models-panel')
        .querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      fireEvent.click(boxes[1]);

      fireEvent.click(screen.getByText('Save curation'));

      await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
      expect(mockToastWarning).toHaveBeenCalledWith(
        expect.stringContaining('could not be verified')
      );
      expect(mockToastError).not.toHaveBeenCalled();
      expect(mockListProviders).toHaveBeenCalledTimes(2);
    });

    it('merges cached static provider models into the candidate list', async () => {
      const provider = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({ models: [{ id: 'kimi-k3', name: 'K3' }] });
      mockRequest.mockImplementation((_method: string, params?: { forceRefresh?: boolean }) => {
        if (params?.forceRefresh) {
          return Promise.resolve({ models: [{ id: 'kimi-k3', provider: 'kimi' }] });
        }
        return Promise.resolve({
          models: [
            { id: 'kimi-k3', display_name: 'K3', provider: 'kimi' },
            { id: 'kimi-offline', display_name: 'Offline Static', provider: 'kimi' },
          ],
        });
      });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() =>
        expect(screen.getByTestId('visible-models-panel').textContent).toContain('kimi-offline')
      );

      const panelEl = screen.getByTestId('visible-models-panel');
      expect(panelEl.textContent).toContain('kimi-k3');

      const boxes = panelEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(boxes[0].checked).toBe(true);
      expect(boxes[1].checked).toBe(false);
      fireEvent.click(boxes[1]);
      expect(panelEl.textContent).toContain('2 of 2 selected (unsaved).');

      fireEvent.click(screen.getByText('Save curation'));

      await waitFor(() => expect(mockUpdateProvider).toHaveBeenCalled());
      const [_, params] = mockUpdateProvider.mock.calls[0] as [string, { configJson: string }];
      const stored = JSON.parse(params.configJson).models as Array<{ id: string }>;
      expect(stored.map((model) => model.id).sort()).toEqual(['kimi-k3', 'kimi-offline']);
    });

    it('disables curation checkboxes while candidates are fetching', async () => {
      const provider = createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({ models: [{ id: 'kimi-k3' }] }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockReturnValue(new Promise(() => {}));

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));

      await waitFor(() => {
        const boxes = screen
          .getByTestId('visible-models-panel')
          .querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
        expect(boxes.length).toBeGreaterThan(0);
        for (const box of boxes) {
          expect(box.disabled).toBe(true);
        }
      });
    });

    it('preserves stored model names when saving a subset', async () => {
      const provider = createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({ models: [{ id: 'kimi-k3', name: 'Stored Name' }] }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3', name: 'Remote Name' }, { id: 'kimi-k4' }],
      });
      mockUpdateProvider.mockResolvedValue({ success: true, provider });
      mockRequest.mockResolvedValue({ models: [{ id: 'kimi-k3', provider: 'kimi' }] });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      const panel = await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() => expect(panel.textContent).toContain('kimi-k4'));

      const boxes = panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      fireEvent.click(boxes[1]);

      fireEvent.click(screen.getByText('Save curation'));

      await waitFor(() => expect(mockUpdateProvider).toHaveBeenCalled());
      const [_, params] = mockUpdateProvider.mock.calls[0] as [string, { configJson: string }];
      const stored = JSON.parse(params.configJson).models as Array<{ id: string; name?: string }>;
      expect(stored.find((model) => model.id === 'kimi-k3')?.name).toBe('Stored Name');
    });

    it('rejects a curation that would exceed the config size limit', async () => {
      const provider = createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({ padding: 'x'.repeat(64 * 1024) }),
      });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() =>
        expect(screen.getByTestId('visible-models-panel').textContent).toContain('kimi-k4')
      );

      const boxes = screen
        .getByTestId('visible-models-panel')
        .querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      fireEvent.click(boxes[1]);

      fireEvent.click(screen.getByText('Save curation'));

      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining('too large to store'))
      );
      expect(mockUpdateProvider).not.toHaveBeenCalled();
    });

    it('disables refetching while the selection has unsaved changes', async () => {
      const provider = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [provider] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() =>
        expect(screen.getByTestId('visible-models-panel').textContent).toContain('kimi-k4')
      );

      fireEvent.click(screen.getByText('Fetch models'));
      expect(mockListProviderRemoteModels).toHaveBeenCalledTimes(2);
      await waitFor(() =>
        expect(screen.getByTestId('visible-models-panel').textContent).toContain('kimi-k4')
      );

      const boxes = screen
        .getByTestId('visible-models-panel')
        .querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      fireEvent.click(boxes[0]);

      expect(screen.getByText('Fetch models').closest('button')).toHaveProperty('disabled', true);
    });

    it('discards a fetch whose cached lookup resolves after the provider changed', async () => {
      const p1 = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      const p2 = createMockProvider('k1', 'kimi', {
        displayName: 'Kimi',
        configJson: JSON.stringify({ region: 'global' }),
      });
      mockListProviders.mockResolvedValue({ providers: [p1] });
      mockListProviderRemoteModels.mockResolvedValue({ models: [{ id: 'kimi-k3' }] });

      let resolveCached!: (value: unknown) => void;
      mockRequest.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveCached = resolve;
          })
      );

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() =>
        expect(mockRequest).toHaveBeenCalledWith(
          'models.list',
          { useCache: true },
          { timeout: MODEL_LIST_REQUEST_TIMEOUT_MS }
        )
      );

      mockListProviders.mockResolvedValue({ providers: [p2] });
      const eventHandler = mockOnEvent.mock.calls.find(
        (call) => call[0] === 'providers.changed'
      )?.[1];
      await act(async () => {
        eventHandler?.();
      });

      resolveCached!({ models: [{ id: 'kimi-k3', display_name: 'Stale', provider: 'kimi' }] });

      await waitFor(() =>
        expect(screen.getByTestId('visible-models-panel').textContent).not.toContain('kimi-k3')
      );
    });

    it('keeps the draft when an unrelated provider record write arrives', async () => {
      const p1 = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      const p2 = createMockProvider('k1', 'kimi', { displayName: 'Kimi' });
      mockListProviders.mockResolvedValue({ providers: [p1] });
      mockListProviderRemoteModels.mockResolvedValue({
        models: [{ id: 'kimi-k3' }, { id: 'kimi-k4' }],
      });

      const { container } = render(<ProvidersSettings />);
      await waitFor(() => expect(container.textContent).toContain('Kimi'));
      await expandFirstProvider(container);

      fireEvent.click(screen.getByText('Fetch models'));
      await waitFor(() =>
        expect(screen.getByTestId('visible-models-panel').textContent).toContain('kimi-k4')
      );

      fireEvent.click(
        screen
          .getByTestId('visible-models-panel')
          .querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0]
      );

      mockListProviders.mockResolvedValue({ providers: [p2] });
      const eventHandler = mockOnEvent.mock.calls.find(
        (call) => call[0] === 'providers.changed'
      )?.[1];
      await act(async () => {
        eventHandler?.();
      });
      await waitFor(() => expect(mockListProviders).toHaveBeenCalledTimes(2));

      const panelEl = screen.getByTestId('visible-models-panel');
      expect(panelEl.textContent).toContain('kimi-k3');
      expect(panelEl.textContent).toContain('1 of 2 selected (unsaved).');
    });
  });
});
