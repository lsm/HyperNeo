import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, waitFor, fireEvent } from '@testing-library/preact';
import type { AppMcpServer } from '@hyperneo/shared';

const {
  mockCreateAppMcpServer,
  mockUpdateAppMcpServer,
  mockDeleteAppMcpServer,
  mockSetAppMcpServerEnabled,
  mockToastError,
  mockToastSuccess,
  mockSubscribe,
  mockUnsubscribe,
  mockSkillsSubscribe,
  mockSkillsUnsubscribe,
} = vi.hoisted(() => ({
  mockCreateAppMcpServer: vi.fn(),
  mockUpdateAppMcpServer: vi.fn(),
  mockDeleteAppMcpServer: vi.fn(),
  mockSetAppMcpServerEnabled: vi.fn(),
  mockToastError: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockSubscribe: vi.fn().mockResolvedValue(undefined),
  mockUnsubscribe: vi.fn(),
  mockSkillsSubscribe: vi.fn().mockResolvedValue(undefined),
  mockSkillsUnsubscribe: vi.fn(),
}));

vi.mock('../../../lib/app-mcp-store.ts', () => ({
  appMcpStore: {
    appMcpServers: { value: [] },
    loading: { value: false },
    error: { value: null },
    subscribe: mockSubscribe,
    unsubscribe: mockUnsubscribe,
  },
}));

vi.mock('../../../lib/skills-store.ts', () => ({
  skillsStore: {
    skills: { value: [] },
    isLoading: { value: false },
    loaded: { value: false },
    error: { value: null },
    subscribe: mockSkillsSubscribe,
    unsubscribe: mockSkillsUnsubscribe,
  },
}));

vi.mock('../../../lib/api-helpers.ts', () => ({
  createAppMcpServer: (...args: unknown[]) => mockCreateAppMcpServer(...args),
  updateAppMcpServer: (...args: unknown[]) => mockUpdateAppMcpServer(...args),
  deleteAppMcpServer: (...args: unknown[]) => mockDeleteAppMcpServer(...args),
  setAppMcpServerEnabled: (...args: unknown[]) => mockSetAppMcpServerEnabled(...args),
}));

vi.mock('../../../lib/global-store.ts', () => ({
  globalStore: {
    settings: {
      value: {
        toolSelectionDefaults: {
          version: 1,
          choices: { 'skill:1': { selected: true }, 'mcp:1': { selected: true } },
        },
      },
    },
    refresh: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../../lib/toast.ts', () => ({
  toast: {
    error: (msg: string) => mockToastError(msg),
    success: (msg: string) => mockToastSuccess(msg),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('../../ui/ConfirmModal.tsx', () => ({
  ConfirmModal: ({
    isOpen,
    onClose,
    onConfirm,
    title,
    message,
    confirmText,
    isLoading,
  }: {
    isOpen: boolean;
    onClose: () => void;
    onConfirm: () => void;
    title: string;
    message: string;
    confirmText?: string;
    isLoading?: boolean;
  }) =>
    isOpen ? (
      <div data-testid="confirm-modal">
        <span data-testid="confirm-title">{title}</span>
        <span data-testid="confirm-message">{message}</span>
        <button data-testid="confirm-cancel" onClick={onClose}>
          Cancel
        </button>
        <button data-testid="confirm-ok" onClick={onConfirm} disabled={isLoading}>
          {confirmText ?? 'Confirm'}
        </button>
      </div>
    ) : null,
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
  SettingsToggle: ({
    checked,
    onChange,
    disabled,
  }: {
    checked: boolean;
    onChange: (v: boolean) => void;
    disabled?: boolean;
  }) => (
    <button
      data-testid="settings-toggle"
      data-checked={String(checked)}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      Toggle
    </button>
  ),
}));

vi.mock('../../ui/Button.tsx', () => ({
  Button: ({
    children,
    variant,
    size,
    type,
    onClick,
    disabled,
    loading,
    ...rest
  }: {
    children: import('preact').ComponentChildren;
    variant?: string;
    size?: string;
    type?: 'button' | 'submit';
    onClick?: () => void;
    disabled?: boolean;
    loading?: boolean;
    [key: string]: unknown;
  }) => (
    <button
      data-testid={`button-${variant || 'primary'}`}
      data-size={size}
      data-type={type}
      disabled={disabled || loading}
      onClick={onClick}
    >
      {loading && <span data-testid="button-loading">Loading...</span>}
      {children}
    </button>
  ),
}));

import { AppMcpServersSettings } from '../AppMcpServersSettings.tsx';
import { appMcpStore } from '../../../lib/app-mcp-store.ts';
import { skillsStore } from '../../../lib/skills-store.ts';

function makeServer(id: string, overrides: Partial<AppMcpServer> = {}): AppMcpServer {
  return {
    id,
    name: `Server ${id}`,
    sourceType: 'stdio',
    command: 'npx',
    args: ['-y', '@some/server'],
    env: {},
    enabled: true,
    source: 'user',
    ...overrides,
  };
}

describe('AppMcpServersSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();

    appMcpStore.appMcpServers.value = [];
    appMcpStore.loading.value = false;
    appMcpStore.error.value = null;
    skillsStore.skills.value = [];
    skillsStore.loaded.value = true;

    mockCreateAppMcpServer.mockResolvedValue({
      server: makeServer('new', { name: 'new-server' }),
    });
    mockUpdateAppMcpServer.mockResolvedValue({ ok: true });
    mockDeleteAppMcpServer.mockResolvedValue({ success: true });
    mockSetAppMcpServerEnabled.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe('Server List Display', () => {
    it('should show empty state when no servers', () => {
      appMcpStore.appMcpServers.value = [];

      render(<AppMcpServersSettings />);

      expect(screen.getByText(/No MCP servers configured/)).toBeTruthy();
    });

    it('should show loading state when loading', () => {
      appMcpStore.loading.value = true;
      appMcpStore.appMcpServers.value = [];

      render(<AppMcpServersSettings />);

      expect(screen.getByText('Loading servers...')).toBeTruthy();
    });

    it('should show error state when there is an error', () => {
      appMcpStore.error.value = 'Failed to connect';

      render(<AppMcpServersSettings />);

      expect(screen.getByText(/Failed to connect/)).toBeTruthy();
    });

    it('should display server name and source type', () => {
      const servers = [
        makeServer('1', { name: 'my-stdio-server', sourceType: 'stdio' }),
        makeServer('2', { name: 'fetch-mcp', sourceType: 'http', url: 'http://localhost:8080' }),
      ];
      appMcpStore.appMcpServers.value = servers;

      render(<AppMcpServersSettings />);

      expect(screen.getByText('my-stdio-server')).toBeTruthy();
      expect(screen.getByText('fetch-mcp')).toBeTruthy();
      expect(screen.getByText('stdio')).toBeTruthy();
      expect(screen.getByText('http')).toBeTruthy();
    });

    it('should show description if present', () => {
      const servers = [makeServer('1', { name: 'test', description: 'A test server' })];
      appMcpStore.appMcpServers.value = servers;

      render(<AppMcpServersSettings />);

      expect(screen.getByText('A test server')).toBeTruthy();
    });

    it('should surface the last attach failure for a server that did not attach', () => {
      appMcpStore.appMcpServers.value = [
        makeServer('1', {
          name: 'blank-args',
          lastAttachError: 'Spread syntax requires ...iterable not be null or undefined',
        }),
      ];

      render(<AppMcpServersSettings />);

      const banner = screen.getByTestId('mcp-attach-error-blank-args');
      expect(banner.textContent).toContain('Failed to attach');
      expect(banner.textContent).toContain('Spread syntax requires');
    });

    it('should not show an attach failure for a server with no recorded error', () => {
      appMcpStore.appMcpServers.value = [makeServer('1', { name: 'healthy' })];

      render(<AppMcpServersSettings />);

      expect(screen.queryByTestId('mcp-attach-error-healthy')).toBeNull();
    });

    it('should show the informational note about env vars', () => {
      render(<AppMcpServersSettings />);

      expect(screen.getByText(/keep secrets in a system environment variable/)).toBeTruthy();
    });

    it('should show Add MCP Server button', () => {
      render(<AppMcpServersSettings />);

      expect(screen.getByText('Add MCP server')).toBeTruthy();
    });

    it('should show delete and edit buttons for each server', () => {
      const servers = [makeServer('1', { name: 'test-server' })];
      appMcpStore.appMcpServers.value = servers;

      render(<AppMcpServersSettings />);

      expect(screen.getByTitle('Edit')).toBeTruthy();
      expect(screen.getByTitle('Delete')).toBeTruthy();
    });

    it('should show toggle for each server', () => {
      const servers = [makeServer('1', { name: 'test-server', enabled: true })];
      appMcpStore.appMcpServers.value = servers;

      render(<AppMcpServersSettings />);

      expect(screen.getByTestId('settings-toggle')).toBeTruthy();
    });
  });

  describe('Subscribe/Unsubscribe', () => {
    it('should call subscribe on mount', () => {
      render(<AppMcpServersSettings />);

      expect(mockSubscribe).toHaveBeenCalled();
    });

    it('should unsubscribe on unmount', () => {
      const { unmount } = render(<AppMcpServersSettings />);
      unmount();

      expect(mockUnsubscribe).toHaveBeenCalled();
    });
  });

  describe('Add Server Form', () => {
    it('expands the add form inside the section when Add MCP Server is clicked', () => {
      appMcpStore.appMcpServers.value = [makeServer('1')];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));

      const panel = screen.getByRole('region', { name: 'Add MCP server' });
      expect(screen.getByTestId('settings-section').contains(panel)).toBe(true);
      expect(screen.getByTestId('settings-group').contains(panel)).toBe(false);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('collapses the add form on Escape', () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));
      fireEvent.keyDown(screen.getByPlaceholderText('e.g., my-mcp-server'), { key: 'Escape' });

      expect(screen.queryByTestId('settings-inline-editor')).toBeNull();
    });

    it('should close form when Cancel button is clicked', () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));
      expect(screen.getByTestId('settings-inline-editor')).toBeTruthy();

      fireEvent.click(screen.getByText('Cancel'));
      expect(screen.queryByTestId('settings-inline-editor')).toBeNull();
    });

    it('should call createAppMcpServer with correct data when form is submitted', async () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));

      const nameInput = screen.getByPlaceholderText('e.g., my-mcp-server');
      fireEvent.change(nameInput, { target: { value: 'test-server' } });

      const commandInput = screen.getByPlaceholderText('e.g., npx');
      fireEvent.change(commandInput, { target: { value: 'npx' } });

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(mockCreateAppMcpServer).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'test-server',
            sourceType: 'stdio',
            command: 'npx',
          })
        );
      });
    });

    it('should show validation error when name is empty', async () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(screen.getByText('Name is required')).toBeTruthy();
      });
      expect(mockCreateAppMcpServer).not.toHaveBeenCalled();
    });

    it('should show validation error when command is empty for stdio type', async () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));

      const nameInput = screen.getByPlaceholderText('e.g., my-mcp-server');
      fireEvent.change(nameInput, { target: { value: 'test-server' } });

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(screen.getByText('Command is required for stdio servers')).toBeTruthy();
      });
      expect(mockCreateAppMcpServer).not.toHaveBeenCalled();
    });

    it('should show success toast after adding server', async () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));
      const nameInput = screen.getByPlaceholderText('e.g., my-mcp-server');
      fireEvent.change(nameInput, { target: { value: 'test-server' } });
      const commandInput = screen.getByPlaceholderText('e.g., npx');
      fireEvent.change(commandInput, { target: { value: 'npx' } });

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(mockToastSuccess).toHaveBeenCalledWith('Added "test-server"');
      });
    });

    it('should collapse the form after successful add', async () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));
      const nameInput = screen.getByPlaceholderText('e.g., my-mcp-server');
      fireEvent.change(nameInput, { target: { value: 'test-server' } });
      const commandInput = screen.getByPlaceholderText('e.g., npx');
      fireEvent.change(commandInput, { target: { value: 'npx' } });

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(screen.queryByTestId('settings-inline-editor')).toBeNull();
      });
    });

    it('should show error toast when add fails', async () => {
      appMcpStore.appMcpServers.value = [];
      mockCreateAppMcpServer.mockRejectedValueOnce(new Error('Failed to add server'));
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));
      const nameInput = screen.getByPlaceholderText('e.g., my-mcp-server');
      fireEvent.change(nameInput, { target: { value: 'test-server' } });
      const commandInput = screen.getByPlaceholderText('e.g., npx');
      fireEvent.change(commandInput, { target: { value: 'npx' } });

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith('Failed to add server');
      });
    });
  });

  describe('Edit Server', () => {
    it('expands the edit form inside the edited server row only', () => {
      appMcpStore.appMcpServers.value = [
        makeServer('1', { name: 'first' }),
        makeServer('2', { name: 'second' }),
      ];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getAllByTitle('Edit')[1]);

      const panel = screen.getByRole('region', { name: 'Edit MCP server' });
      const rows = screen.getByTestId('settings-group').children;
      expect(rows[1].contains(panel)).toBe(true);
      expect(rows[0].contains(panel)).toBe(false);
      expect((screen.getByDisplayValue('second') as HTMLInputElement).value).toBe('second');
    });

    it('should open edit form with pre-populated data when Edit button is clicked', () => {
      const servers = [
        makeServer('1', { name: 'test-server', command: 'npx', description: 'Test desc' }),
      ];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Edit'));

      const panel = screen.getByRole('region', { name: 'Edit MCP server' });
      expect(screen.getByTestId('settings-group').contains(panel)).toBe(true);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect((screen.getByDisplayValue('test-server') as HTMLInputElement).value).toBe(
        'test-server'
      );
    });

    it('should call updateAppMcpServer with correct data when form is submitted', async () => {
      const servers = [makeServer('1', { name: 'old-name', command: 'npx' })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Edit'));

      const nameInput = screen.getByDisplayValue('old-name');
      fireEvent.change(nameInput, { target: { value: 'updated-name' } });

      fireEvent.click(screen.getByText('Save changes'));

      await waitFor(() => {
        expect(mockUpdateAppMcpServer).toHaveBeenCalledWith(
          '1',
          expect.objectContaining({
            name: 'updated-name',
          })
        );
      });
    });

    it('should show success toast after updating server', async () => {
      const servers = [makeServer('1', { name: 'test-server', command: 'npx' })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Edit'));
      const nameInput = screen.getByDisplayValue('test-server');
      fireEvent.change(nameInput, { target: { value: 'new-name' } });

      fireEvent.click(screen.getByText('Save changes'));

      await waitFor(() => {
        expect(mockToastSuccess).toHaveBeenCalledWith('Updated "new-name"');
      });
    });
  });

  describe('stdio argument boundaries', () => {
    it.each([
      ['-y ./synthetic-server', ['-y', './synthetic-server']],
      ['--root "/synthetic/folder with spaces"', ['--root', '/synthetic/folder with spaces']],
      ["--label 'two words'", ['--label', 'two words']],
      ['--label two\\ words ""', ['--label', 'two words', '']],
    ])('creates literal argv from %s', async (input, args) => {
      render(<AppMcpServersSettings />);
      fireEvent.click(screen.getByText('Add MCP server'));
      fireEvent.change(screen.getByPlaceholderText('e.g., my-mcp-server'), {
        target: { value: 'argv-recorder' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g., npx'), {
        target: { value: 'synthetic-recorder' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g., -y @tokenizin/mcp-npx-fetch'), {
        target: { value: input },
      });
      fireEvent.click(screen.getByText('Add server'));
      await waitFor(() =>
        expect(mockCreateAppMcpServer).toHaveBeenCalledWith(expect.objectContaining({ args }))
      );
    });

    it('preserves existing argv when the edit form is saved unchanged', async () => {
      const args = [
        '--root',
        '/synthetic/folder with spaces',
        'a"quote',
        "it's literal",
        'C:\\synthetic\\a folder',
        '',
      ];
      appMcpStore.appMcpServers.value = [makeServer('argv', { name: 'argv-recorder', args })];
      render(<AppMcpServersSettings />);
      fireEvent.click(screen.getByTitle('Edit'));
      fireEvent.click(screen.getByText('Save changes'));
      await waitFor(() =>
        expect(mockUpdateAppMcpServer).toHaveBeenCalledWith(
          'argv',
          expect.objectContaining({ args })
        )
      );
    });

    it('keeps an unmatched quote in the form instead of saving altered arguments', async () => {
      render(<AppMcpServersSettings />);
      fireEvent.click(screen.getByText('Add MCP server'));
      fireEvent.change(screen.getByPlaceholderText('e.g., my-mcp-server'), {
        target: { value: 'argv-recorder' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g., npx'), {
        target: { value: 'synthetic-recorder' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g., -y @tokenizin/mcp-npx-fetch'), {
        target: { value: '--root "unfinished' },
      });
      fireEvent.click(screen.getByText('Add server'));
      expect(screen.getByText('Args contain an unmatched quote')).toBeTruthy();
      expect(mockCreateAppMcpServer).not.toHaveBeenCalled();
    });
  });

  describe('Delete Confirmation', () => {
    it('should show delete confirmation modal when Delete button is clicked', () => {
      const servers = [makeServer('1', { name: 'test-server' })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Delete'));

      expect(screen.getByTestId('confirm-modal')).toBeTruthy();
      expect(screen.getByTestId('confirm-title').textContent).toBe('Delete MCP server');
      expect(screen.getByTestId('confirm-message').textContent).toContain('test-server');
    });

    it('should close confirmation modal when Cancel is clicked', () => {
      const servers = [makeServer('1', { name: 'test-server' })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Delete'));
      expect(screen.getByTestId('confirm-modal')).toBeTruthy();

      fireEvent.click(screen.getByTestId('confirm-cancel'));
      expect(screen.queryByTestId('confirm-modal')).toBeNull();
    });

    it('should call deleteAppMcpServer when confirm delete is clicked', async () => {
      const servers = [makeServer('1', { name: 'test-server' })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Delete'));
      fireEvent.click(screen.getByTestId('confirm-ok'));

      await waitFor(() => {
        expect(mockDeleteAppMcpServer).toHaveBeenCalledWith('1');
      });
    });

    it('should show success toast after deleting server', async () => {
      const servers = [makeServer('1', { name: 'test-server' })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Delete'));
      fireEvent.click(screen.getByTestId('confirm-ok'));

      await waitFor(() => {
        expect(mockToastSuccess).toHaveBeenCalledWith('Deleted "test-server"');
      });
    });

    it('should close confirmation modal after successful delete', async () => {
      const servers = [makeServer('1', { name: 'test-server' })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Delete'));
      expect(screen.getByTestId('confirm-modal')).toBeTruthy();

      fireEvent.click(screen.getByTestId('confirm-ok'));

      await waitFor(() => {
        expect(screen.queryByTestId('confirm-modal')).toBeNull();
      });
    });

    it('should show error toast when delete fails', async () => {
      const servers = [makeServer('1', { name: 'test-server' })];
      appMcpStore.appMcpServers.value = servers;
      mockDeleteAppMcpServer.mockRejectedValueOnce(new Error('Delete failed'));
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByTitle('Delete'));
      fireEvent.click(screen.getByTestId('confirm-ok'));

      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith('Delete failed');
      });
    });
  });

  describe('Toggle', () => {
    it('should call setAppMcpServerEnabled when toggle is clicked', async () => {
      const servers = [makeServer('1', { name: 'test-server', enabled: true })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      const toggle = screen.getByTestId('settings-toggle');
      fireEvent.click(toggle);

      await waitFor(() => {
        expect(mockSetAppMcpServerEnabled).toHaveBeenCalledWith('1', false);
      });
    });

    it('should show success toast after toggling', async () => {
      const servers = [makeServer('1', { name: 'test-server', enabled: true })];
      appMcpStore.appMcpServers.value = servers;
      render(<AppMcpServersSettings />);

      const toggle = screen.getByTestId('settings-toggle');
      fireEvent.click(toggle);

      await waitFor(() => {
        expect(mockToastSuccess).toHaveBeenCalledWith('New-session default off: test-server');
      });
    });

    it('should show error toast when toggle fails', async () => {
      const servers = [makeServer('1', { name: 'test-server', enabled: true })];
      appMcpStore.appMcpServers.value = servers;
      mockSetAppMcpServerEnabled.mockRejectedValueOnce(new Error('Toggle failed'));
      render(<AppMcpServersSettings />);

      const toggle = screen.getByTestId('settings-toggle');
      fireEvent.click(toggle);

      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith('Toggle failed');
      });
    });
  });

  describe('HTTP/SSE Server Validation', () => {
    it('should require URL for SSE source type', async () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));

      const selectEl = screen.getByRole('combobox');
      fireEvent.change(selectEl, { target: { value: 'sse' } });

      const nameInput = screen.getByPlaceholderText('e.g., my-mcp-server');
      fireEvent.change(nameInput, { target: { value: 'sse-server' } });

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(screen.getByText('URL is required for SSE/HTTP servers')).toBeTruthy();
      });
      expect(mockCreateAppMcpServer).not.toHaveBeenCalled();
    });

    it('should require URL for HTTP source type', async () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));

      const selectEl = screen.getByRole('combobox');
      fireEvent.change(selectEl, { target: { value: 'http' } });

      const nameInput = screen.getByPlaceholderText('e.g., my-mcp-server');
      fireEvent.change(nameInput, { target: { value: 'http-server' } });

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(screen.getByText('URL is required for SSE/HTTP servers')).toBeTruthy();
      });
      expect(mockCreateAppMcpServer).not.toHaveBeenCalled();
    });

    it('should validate URL format for HTTP source type', async () => {
      appMcpStore.appMcpServers.value = [];
      render(<AppMcpServersSettings />);

      fireEvent.click(screen.getByText('Add MCP server'));

      const selectEl = screen.getByRole('combobox');
      fireEvent.change(selectEl, { target: { value: 'http' } });

      const nameInput = screen.getByPlaceholderText('e.g., my-mcp-server');
      fireEvent.change(nameInput, { target: { value: 'http-server' } });

      const urlInput = screen.getByPlaceholderText('e.g., http://localhost:8080/sse');
      fireEvent.change(urlInput, { target: { value: 'invalid-url' } });

      fireEvent.click(screen.getByText('Add server'));

      await waitFor(() => {
        expect(screen.getByText('URL must start with http:// or https://')).toBeTruthy();
      });
      expect(mockCreateAppMcpServer).not.toHaveBeenCalled();
    });
  });
});
