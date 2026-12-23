import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, waitFor, fireEvent } from '@testing-library/preact';
import type { AppSkill } from '@hyperneo/shared';

const {
  mockAddSkill,
  mockUpdateSkill,
  mockRemoveSkill,
  mockSetEnabled,
  mockInstallSkillFromGit,
  mockToastError,
  mockToastSuccess,
  mockSubscribe,
  mockUnsubscribe,
  mockSkillsSignal,
  mockIsLoadingSignal,
  mockErrorSignal,
  mockGetHubIfConnected,
} = vi.hoisted(() => {
  const mockSkillsSignal = { value: [] as AppSkill[] };
  const mockIsLoadingSignal = { value: false };
  const mockErrorSignal = { value: null as string | null };
  return {
    mockAddSkill: vi.fn(),
    mockUpdateSkill: vi.fn(),
    mockRemoveSkill: vi.fn(),
    mockSetEnabled: vi.fn(),
    mockInstallSkillFromGit: vi.fn(),
    mockToastError: vi.fn(),
    mockToastSuccess: vi.fn(),
    mockSubscribe: vi.fn().mockResolvedValue(undefined),
    mockUnsubscribe: vi.fn(),
    mockSkillsSignal,
    mockIsLoadingSignal,
    mockErrorSignal,
    mockGetHubIfConnected: vi.fn(),
  };
});

vi.mock('../../../lib/skills-store.ts', () => ({
  skillsStore: {
    addSkill: (...args: unknown[]) => mockAddSkill(...args),
    updateSkill: (...args: unknown[]) => mockUpdateSkill(...args),
    removeSkill: (...args: unknown[]) => mockRemoveSkill(...args),
    setEnabled: (...args: unknown[]) => mockSetEnabled(...args),
    installSkillFromGit: (...args: unknown[]) => mockInstallSkillFromGit(...args),
  },
}));

vi.mock('../../../hooks/useSkills.ts', () => ({
  useSkills: () => ({
    skills: mockSkillsSignal.value,
    isLoading: mockIsLoadingSignal.value,
    error: mockErrorSignal.value,
  }),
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

vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHubIfConnected: () => mockGetHubIfConnected(),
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
      data-testid={`button-${variant ?? 'primary'}`}
      data-size={size}
      type={type ?? 'button'}
      disabled={disabled ?? loading}
      onClick={onClick}
      {...rest}
    >
      {loading && <span data-testid="button-loading">Loading...</span>}
      {children}
    </button>
  ),
}));

import { SkillsRegistry } from '../SkillsRegistry.tsx';
import { AddSkillForm } from '../AddSkillForm.tsx';
import { EditSkillForm } from '../EditSkillForm.tsx';

function makeSkill(id: string, overrides: Partial<AppSkill> = {}): AppSkill {
  return {
    id,
    name: `skill-${id}`,
    displayName: `Skill ${id}`,
    description: `Description for skill ${id}`,
    sourceType: 'builtin',
    config: { type: 'builtin', commandName: `cmd-${id}` },
    enabled: true,
    builtIn: false,
    validationStatus: 'valid',
    createdAt: 1000000,
    ...overrides,
  };
}

describe('SkillsRegistry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    mockSkillsSignal.value = [];
    mockIsLoadingSignal.value = false;
    mockErrorSignal.value = null;

    mockAddSkill.mockResolvedValue(makeSkill('new'));
    mockUpdateSkill.mockResolvedValue(makeSkill('1'));
    mockRemoveSkill.mockResolvedValue(true);
    mockSetEnabled.mockResolvedValue(makeSkill('1'));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe('Skill List Display', () => {
    it('should show empty state when no skills', () => {
      render(<SkillsRegistry />);
      expect(screen.getByText(/No skills added yet/)).toBeTruthy();
    });

    it('should show loading state', () => {
      mockIsLoadingSignal.value = true;
      mockSkillsSignal.value = [];
      render(<SkillsRegistry />);
      expect(screen.getByText('Loading skills...')).toBeTruthy();
    });

    it('should show error state', () => {
      mockErrorSignal.value = 'Connection failed';
      render(<SkillsRegistry />);
      expect(screen.getByText(/Connection failed/)).toBeTruthy();
    });

    it('should display skill displayName and sourceType badge', () => {
      mockSkillsSignal.value = [
        makeSkill('1', { displayName: 'Web Search', sourceType: 'builtin' }),
        makeSkill('2', { displayName: 'My Plugin', sourceType: 'plugin' }),
      ];
      render(<SkillsRegistry />);
      expect(screen.getByText('Web Search')).toBeTruthy();
      expect(screen.getByText('My Plugin')).toBeTruthy();
      expect(screen.getByText('built-in')).toBeTruthy();
      expect(screen.getByText('plugin')).toBeTruthy();
    });

    it('should display description when present', () => {
      mockSkillsSignal.value = [makeSkill('1', { description: 'A useful skill' })];
      render(<SkillsRegistry />);
      expect(screen.getByText('A useful skill')).toBeTruthy();
    });

    it('should show edit and delete buttons for non-built-in skills', () => {
      mockSkillsSignal.value = [makeSkill('1', { builtIn: false })];
      render(<SkillsRegistry />);
      expect(screen.getByTitle('Edit')).toBeTruthy();
      expect(screen.getByTitle('Delete')).toBeTruthy();
    });

    it('should not show edit/delete buttons for built-in skills', () => {
      mockSkillsSignal.value = [makeSkill('1', { builtIn: true })];
      render(<SkillsRegistry />);
      expect(screen.queryByTitle('Edit')).toBeNull();
      expect(screen.queryByTitle('Delete')).toBeNull();
    });

    it('lists neither MCP server wrappers nor Space-only internal skills', () => {
      mockSkillsSignal.value = [
        makeSkill('1', { displayName: 'Playwright' }),
        makeSkill('2', {
          displayName: 'Fetch MCP',
          sourceType: 'mcp_server',
          config: { type: 'mcp_server', appMcpServerId: 'fetch' },
        }),
        makeSkill('3', {
          displayName: 'Space Coordination (POC)',
          config: { type: 'builtin', commandName: 'space-coordination', spaceOnly: true },
        }),
      ];
      render(<SkillsRegistry />);
      expect(screen.getByText('Playwright')).toBeTruthy();
      expect(screen.queryByText('Fetch MCP')).toBeNull();
      expect(screen.queryByText('Space Coordination (POC)')).toBeNull();
      expect(screen.getAllByTestId('settings-toggle')).toHaveLength(1);
    });

    it('should show toggle for each skill', () => {
      mockSkillsSignal.value = [makeSkill('1')];
      render(<SkillsRegistry />);
      expect(screen.getByTestId('settings-toggle')).toBeTruthy();
    });

    it('should show Add Skill button', () => {
      render(<SkillsRegistry />);
      expect(screen.getByText('Add skill')).toBeTruthy();
    });

    it('should show Install from Git button', () => {
      render(<SkillsRegistry />);
      expect(screen.getByText('Install from Git')).toBeTruthy();
    });
  });

  describe('Toggle', () => {
    it('should call setEnabled when toggle is clicked', async () => {
      mockSkillsSignal.value = [makeSkill('1', { enabled: true })];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTestId('settings-toggle'));

      await waitFor(() => {
        expect(mockSetEnabled).toHaveBeenCalledWith('1', false);
      });
    });

    it('should show success toast after toggling', async () => {
      mockSkillsSignal.value = [makeSkill('1', { displayName: 'Web Search', enabled: true })];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTestId('settings-toggle'));

      await waitFor(() => {
        expect(mockToastSuccess).toHaveBeenCalledWith('New-session default off: Web Search');
      });
    });

    it('should show error toast when toggle fails', async () => {
      mockSkillsSignal.value = [makeSkill('1', { enabled: true })];
      mockSetEnabled.mockRejectedValueOnce(new Error('Toggle failed'));
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTestId('settings-toggle'));

      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith('Toggle failed');
      });
    });
  });

  describe('Delete', () => {
    it('should show delete confirmation when Delete button is clicked', () => {
      mockSkillsSignal.value = [makeSkill('1', { displayName: 'My Skill', builtIn: false })];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTitle('Delete'));

      expect(screen.getByTestId('confirm-modal')).toBeTruthy();
      expect(screen.getByTestId('confirm-title').textContent).toBe('Delete skill');
      expect(screen.getByTestId('confirm-message').textContent).toContain('My Skill');
    });

    it('should call removeSkill when confirmed', async () => {
      mockSkillsSignal.value = [makeSkill('1', { builtIn: false })];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTitle('Delete'));
      fireEvent.click(screen.getByTestId('confirm-ok'));

      await waitFor(() => {
        expect(mockRemoveSkill).toHaveBeenCalledWith('1');
      });
    });

    it('should show success toast after delete', async () => {
      mockSkillsSignal.value = [makeSkill('1', { displayName: 'My Skill', builtIn: false })];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTitle('Delete'));
      fireEvent.click(screen.getByTestId('confirm-ok'));

      await waitFor(() => {
        expect(mockToastSuccess).toHaveBeenCalledWith('Deleted "My Skill"');
      });
    });

    it('should close confirmation after successful delete', async () => {
      mockSkillsSignal.value = [makeSkill('1', { builtIn: false })];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTitle('Delete'));
      expect(screen.getByTestId('confirm-modal')).toBeTruthy();

      fireEvent.click(screen.getByTestId('confirm-ok'));

      await waitFor(() => {
        expect(screen.queryByTestId('confirm-modal')).toBeNull();
      });
    });

    it('should show error toast when delete fails', async () => {
      mockSkillsSignal.value = [makeSkill('1', { builtIn: false })];
      mockRemoveSkill.mockRejectedValueOnce(new Error('Delete failed'));
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTitle('Delete'));
      fireEvent.click(screen.getByTestId('confirm-ok'));

      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith('Delete failed');
      });
    });

    it('should close confirmation when Cancel is clicked', () => {
      mockSkillsSignal.value = [makeSkill('1', { builtIn: false })];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByTitle('Delete'));
      expect(screen.getByTestId('confirm-modal')).toBeTruthy();

      fireEvent.click(screen.getByTestId('confirm-cancel'));
      expect(screen.queryByTestId('confirm-modal')).toBeNull();
    });
  });

  describe('Inline editors', () => {
    it('expands the Add Skill form in the section, not in a dialog', () => {
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByText('Add skill'));

      const panel = screen.getByRole('region', { name: 'Add skill' });
      expect(screen.getByTestId('settings-section').contains(panel)).toBe(true);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('expands the Install from Git form in the section, not in a dialog', () => {
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByText('Install from Git'));

      const panel = screen.getByRole('region', { name: 'Install skill from Git' });
      expect(screen.getByTestId('settings-section').contains(panel)).toBe(true);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('expands the Edit Skill form inside the edited skill row', () => {
      mockSkillsSignal.value = [
        makeSkill('1', { builtIn: false, displayName: 'First' }),
        makeSkill('2', { builtIn: false, displayName: 'Second' }),
      ];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getAllByTitle('Edit')[1]);

      const panel = screen.getByRole('region', { name: 'Edit skill' });
      const rows = screen.getByTestId('settings-group').children;
      expect(rows[1].contains(panel)).toBe(true);
      expect(rows[0].contains(panel)).toBe(false);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('keeps one inline editor open at a time', () => {
      mockSkillsSignal.value = [makeSkill('1', { builtIn: false })];
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByText('Add skill'));
      fireEvent.click(screen.getByTitle('Edit'));

      expect(screen.queryByRole('region', { name: 'Add skill' })).toBeNull();
      expect(screen.getAllByTestId('settings-inline-editor')).toHaveLength(1);
    });

    it('collapses the open editor on Escape', () => {
      render(<SkillsRegistry />);

      fireEvent.click(screen.getByText('Install from Git'));
      fireEvent.keyDown(screen.getByPlaceholderText(/github\.com\/owner/), { key: 'Escape' });

      expect(screen.queryByTestId('settings-inline-editor')).toBeNull();
    });
  });
});

describe('AddSkillForm', () => {
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    mockAddSkill.mockResolvedValue(makeSkill('new'));
    mockGetHubIfConnected.mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders an inline panel, not a dialog', () => {
    render(<AddSkillForm onClose={onClose} />);
    expect(screen.getByRole('region', { name: 'Add skill' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('should auto-derive slug from display name', () => {
    render(<AddSkillForm onClose={onClose} />);

    const displayNameInput = screen.getByPlaceholderText('e.g., Web Search');
    fireEvent.change(displayNameInput, { target: { value: 'My Cool Skill' } });

    const nameInput = screen.getByPlaceholderText('e.g., web-search');
    expect((nameInput as HTMLInputElement).value).toBe('my-cool-skill');
  });

  it('should not override slug when name was manually edited', () => {
    render(<AddSkillForm onClose={onClose} />);

    const nameInput = screen.getByPlaceholderText('e.g., web-search');
    fireEvent.change(nameInput, { target: { value: 'custom-slug' } });

    const displayNameInput = screen.getByPlaceholderText('e.g., Web Search');
    fireEvent.change(displayNameInput, { target: { value: 'Something Else' } });

    expect((nameInput as HTMLInputElement).value).toBe('custom-slug');
  });

  it('should show validation error when display name is empty', async () => {
    render(<AddSkillForm onClose={onClose} />);

    fireEvent.click(screen.getByTestId('button-primary'));

    await waitFor(() => {
      expect(screen.getByText('Display name is required')).toBeTruthy();
    });
    expect(mockAddSkill).not.toHaveBeenCalled();
  });

  it('should show validation error when name has invalid chars', async () => {
    render(<AddSkillForm onClose={onClose} />);

    const displayNameInput = screen.getByPlaceholderText('e.g., Web Search');
    fireEvent.change(displayNameInput, { target: { value: 'Test' } });

    const nameInput = screen.getByPlaceholderText('e.g., web-search');
    fireEvent.change(nameInput, { target: { value: 'Invalid Name!' } });

    fireEvent.click(screen.getByTestId('button-primary'));

    await waitFor(() => {
      expect(screen.getByText(/lowercase letters, numbers, and hyphens/)).toBeTruthy();
    });
  });

  it('should show command name field for built-in source type', () => {
    render(<AddSkillForm onClose={onClose} />);
    expect(screen.getByPlaceholderText('e.g., update-config')).toBeTruthy();
  });

  it('should show plugin path field when plugin source type is selected', () => {
    render(<AddSkillForm onClose={onClose} />);

    const pluginRadio = screen.getByDisplayValue('plugin');
    fireEvent.click(pluginRadio);

    expect(screen.getByPlaceholderText('/path/to/plugin-directory')).toBeTruthy();
  });

  it('should require command name for built-in type', async () => {
    render(<AddSkillForm onClose={onClose} />);

    const displayNameInput = screen.getByPlaceholderText('e.g., Web Search');
    fireEvent.change(displayNameInput, { target: { value: 'My Skill' } });

    fireEvent.click(screen.getByTestId('button-primary'));

    await waitFor(() => {
      expect(screen.getByText('Command name is required for built-in skills')).toBeTruthy();
    });
    expect(mockAddSkill).not.toHaveBeenCalled();
  });

  it('should require plugin path for plugin type', async () => {
    render(<AddSkillForm onClose={onClose} />);

    const pluginRadio = screen.getByDisplayValue('plugin');
    fireEvent.click(pluginRadio);

    const displayNameInput = screen.getByPlaceholderText('e.g., Web Search');
    fireEvent.change(displayNameInput, { target: { value: 'My Skill' } });

    fireEvent.click(screen.getByTestId('button-primary'));

    await waitFor(() => {
      expect(screen.getByText('Plugin directory path is required')).toBeTruthy();
    });
    expect(mockAddSkill).not.toHaveBeenCalled();
  });

  it('should call addSkill with correct params on valid submit', async () => {
    render(<AddSkillForm onClose={onClose} />);

    fireEvent.change(screen.getByPlaceholderText('e.g., Web Search'), {
      target: { value: 'Web Search' },
    });
    fireEvent.change(screen.getByPlaceholderText('e.g., update-config'), {
      target: { value: 'web-search-cmd' },
    });

    fireEvent.click(screen.getByTestId('button-primary'));

    await waitFor(() => {
      expect(mockAddSkill).toHaveBeenCalledWith(
        expect.objectContaining({
          displayName: 'Web Search',
          name: 'web-search',
          sourceType: 'builtin',
          config: { type: 'builtin', commandName: 'web-search-cmd' },
          enabled: true,
        })
      );
    });
  });

  it('should show success toast and close after successful add', async () => {
    render(<AddSkillForm onClose={onClose} />);

    fireEvent.change(screen.getByPlaceholderText('e.g., Web Search'), {
      target: { value: 'My Skill' },
    });
    fireEvent.change(screen.getByPlaceholderText('e.g., update-config'), {
      target: { value: 'my-cmd' },
    });

    fireEvent.click(screen.getByTestId('button-primary'));

    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith('Added "My Skill"');
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('should show error toast when add fails', async () => {
    mockAddSkill.mockRejectedValueOnce(new Error('Server error'));
    render(<AddSkillForm onClose={onClose} />);

    fireEvent.change(screen.getByPlaceholderText('e.g., Web Search'), {
      target: { value: 'My Skill' },
    });
    fireEvent.change(screen.getByPlaceholderText('e.g., update-config'), {
      target: { value: 'my-cmd' },
    });

    fireEvent.click(screen.getByTestId('button-primary'));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Server error');
    });
  });

  it('should close when Cancel is clicked', () => {
    render(<AddSkillForm onClose={onClose} />);
    fireEvent.click(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalled();
  });

  it('offers only skill sources, since MCP servers are added on the MCP servers tab', () => {
    render(<AddSkillForm onClose={onClose} />);
    expect(screen.getByDisplayValue('builtin')).toBeTruthy();
    expect(screen.getByDisplayValue('plugin')).toBeTruthy();
    expect(screen.queryByDisplayValue('mcp_server')).toBeNull();
  });
});

describe('EditSkillForm', () => {
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    mockUpdateSkill.mockResolvedValue(makeSkill('1'));
    mockGetHubIfConnected.mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('should render form pre-populated with skill data', () => {
    const skill = makeSkill('1', {
      displayName: 'Test Skill',
      description: 'A test description',
      sourceType: 'builtin',
      config: { type: 'builtin', commandName: 'test-cmd' },
    });
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    expect(screen.getByRole('region', { name: 'Edit skill' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect((screen.getByDisplayValue('Test Skill') as HTMLInputElement).value).toBe('Test Skill');
    expect((screen.getByDisplayValue('test-cmd') as HTMLInputElement).value).toBe('test-cmd');
  });

  it('should show read-only ID and Created fields', () => {
    const skill = makeSkill('1', {
      id: 'test-uuid-123',
      createdAt: new Date('2024-01-01').getTime(),
    });
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    expect(screen.getByText('test-uuid-123')).toBeTruthy();
  });

  it('should show read-only name field', () => {
    const skill = makeSkill('1', { name: 'my-skill' });
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    expect(screen.getByText('my-skill')).toBeTruthy();
    expect(screen.getByText('Name cannot be changed after creation')).toBeTruthy();
  });

  it('should require display name', async () => {
    const skill = makeSkill('1', { displayName: 'Original' });
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    const displayNameInput = screen.getByDisplayValue('Original');
    fireEvent.change(displayNameInput, { target: { value: '' } });

    fireEvent.click(screen.getByText('Save changes'));

    await waitFor(() => {
      expect(screen.getByText('Display name is required')).toBeTruthy();
    });
    expect(mockUpdateSkill).not.toHaveBeenCalled();
  });

  it('should call updateSkill with correct params', async () => {
    const skill = makeSkill('1', {
      displayName: 'Old Name',
      sourceType: 'builtin',
      config: { type: 'builtin', commandName: 'old-cmd' },
    });
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    const displayNameInput = screen.getByDisplayValue('Old Name');
    fireEvent.change(displayNameInput, { target: { value: 'New Name' } });

    const cmdInput = screen.getByDisplayValue('old-cmd');
    fireEvent.change(cmdInput, { target: { value: 'new-cmd' } });

    fireEvent.click(screen.getByText('Save changes'));

    await waitFor(() => {
      expect(mockUpdateSkill).toHaveBeenCalledWith(
        '1',
        expect.objectContaining({
          displayName: 'New Name',
          config: { type: 'builtin', commandName: 'new-cmd' },
        })
      );
    });
  });

  it('should show success toast and close after save', async () => {
    const skill = makeSkill('1', { displayName: 'My Skill' });
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    fireEvent.click(screen.getByText('Save changes'));

    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith('Updated "My Skill"');
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('should show error toast when update fails', async () => {
    mockUpdateSkill.mockRejectedValueOnce(new Error('Update failed'));
    const skill = makeSkill('1', { displayName: 'My Skill' });
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    fireEvent.click(screen.getByText('Save changes'));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Update failed');
    });
  });

  it('should close when Cancel is clicked', () => {
    const skill = makeSkill('1');
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    fireEvent.click(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalled();
  });

  it('should pre-populate plugin path for plugin skills', () => {
    const skill = makeSkill('1', {
      sourceType: 'plugin',
      config: { type: 'plugin', pluginPath: '/my/plugin/path' },
    });
    render(<EditSkillForm skill={skill} onClose={onClose} />);

    expect((screen.getByDisplayValue('/my/plugin/path') as HTMLInputElement).value).toBe(
      '/my/plugin/path'
    );
  });

  it('calls onClose on Escape', () => {
    const skill = makeSkill('1');
    render(<EditSkillForm skill={skill} onClose={onClose} />);
    fireEvent.keyDown(screen.getByDisplayValue(skill.displayName), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});
