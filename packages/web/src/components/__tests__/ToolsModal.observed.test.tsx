import { cleanup, render, waitFor, act, fireEvent, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session, GetSessionToolInventoryResponse } from '@hyperneo/shared';
import { skillsStore } from '../../lib/skills-store.ts';
import { ToolsModal } from '../ToolsModal.tsx';

const backend = vi.hoisted(() => ({
  request: vi.fn(),
  event: new Map<string, (...args: unknown[]) => void>(),
  connection: null as null | ((state: string) => void),
}));
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHub: async () => ({
      request: backend.request,
      onEvent: (name: string, callback: (...args: unknown[]) => void) => {
        backend.event.set(name, callback);
        return () => backend.event.delete(name);
      },
      onConnection: (callback: (state: string) => void) => {
        backend.connection = callback;
        return () => {
          backend.connection = null;
        };
      },
    }),
  },
}));
vi.mock('../../lib/skills-store.ts', async () => {
  const { signal } = await import('@preact/signals');
  return { skillsStore: { skills: signal([]), subscribe: async () => {}, unsubscribe: () => {} } };
});

const session = {
  id: 'one',
  title: 'Synthetic inbox',
  config: {},
  metadata: {},
  status: 'active',
  workspacePath: '/synthetic',
} as Session;
const closed = {
  state: 'not_running',
  tools: [],
  skills: [],
  plugins: [],
  mcpServers: [],
} satisfies GetSessionToolInventoryResponse;
const attached = (count = 1): GetSessionToolInventoryResponse => ({
  ...closed,
  state: 'observed',
  tools: ['Read'],
  mcpServers: [
    {
      name: 'browser-alias',
      status: 'connected',
      tools: Array.from({ length: count }, (_, i) => `tool${i}`),
    },
  ],
});
let response: GetSessionToolInventoryResponse | Promise<GetSessionToolInventoryResponse>;

beforeEach(() => {
  response = closed;
  backend.event.clear();
  backend.request.mockReset();
  backend.request.mockImplementation(async (name: string) => {
    if (name === 'session.getToolInventory') return response;
    if (name === 'session.mcp.list')
      return {
        entries: [
          {
            server: {
              id: 'browser',
              name: 'browser-server',
              enabled: true,
              sourceType: 'stdio',
              command: 'synthetic',
              args: [],
              source: 'builtin',
            },
            enabled: true,
            source: 'registry',
          },
        ],
      };
    if (name === 'globalTools.getConfig') return { config: {} };
    throw new Error(`Unexpected RPC ${name}`);
  });
  skillsStore.skills.value = [
    {
      id: 'wrapper',
      name: 'browser-alias',
      displayName: 'Synthetic Browser',
      description: '',
      sourceType: 'mcp_server',
      config: { type: 'mcp_server', appMcpServerId: 'browser' },
      enabled: false,
      builtIn: true,
      validationStatus: 'valid',
      createdAt: 0,
    },
    {
      id: 'playwright',
      name: 'playwright',
      displayName: 'Playwright',
      description: '',
      sourceType: 'builtin',
      config: { type: 'builtin', commandName: 'playwright' },
      enabled: true,
      builtIn: true,
      validationStatus: 'valid',
      createdAt: 0,
    },
  ];
});
afterEach(cleanup);

function primaryStatus(view: ReturnType<typeof render>, title: string) {
  const region = view.getByRole('region', { name: 'Use tools in this session' });
  const row = within(region).getByText(title).closest('.rounded-lg') as HTMLElement;
  return within(row).getByText(/Attached|Configured|Connected|Instructions/);
}

describe('ToolsModal observed running inventory', () => {
  it('enables a globally-off linked browser through one canonical Use here action', async () => {
    const current = {
      ...session,
      config: {
        ...session.config,
        toolSelection: {
          version: 1 as const,
          choices: { 'mcp:browser': { selected: false, aliases: ['browser-alias'] } },
        },
      },
    };
    backend.request.mockImplementation(async (name: string, input: unknown) => {
      if (name === 'session.getToolInventory') return response;
      if (name === 'globalTools.getConfig') return { config: {} };
      if (name === 'session.mcp.list')
        return {
          entries: [
            {
              server: { id: 'browser', name: 'browser-server', enabled: false, source: 'builtin' },
              enabled: false,
              source: 'registry',
            },
          ],
        };
      if (name === 'operation.invoke') {
        expect(input).toEqual({
          name: 'session.tools.setChoice',
          input: { sessionId: 'one', key: 'mcp:browser', selected: true },
        });
        response = attached();
        return { ok: true, changed: true, application: 'live' };
      }
      throw new Error(`Unexpected RPC ${name}`);
    });
    const view = render(<ToolsModal isOpen onClose={() => {}} session={current} />);
    fireEvent.click(await view.findByRole('button', { name: 'Use here: Synthetic Browser' }));
    expect(view.queryAllByRole('checkbox')).toHaveLength(0);
    await waitFor(() =>
      expect(view.getByRole('button', { name: 'Stop using here: Synthetic Browser' })).toBeTruthy()
    );
    expect(view.getByText('Saved · applied to the running session')).toBeTruthy();
    fireEvent.click(view.getByText('Advanced settings'));
    expect(view.queryByRole('button', { name: /^MCP Servers/ })).toBeNull();
    expect(view.getByText('Claude Code Preset')).toBeTruthy();
    await waitFor(() => expect(view.getAllByText('Attached · 1 tool').length).toBeGreaterThan(0));
    expect(
      backend.request.mock.calls.some(([name]) =>
        ['tools.save', 'mcp.enablement.setOverride', 'session.interrupt'].includes(name)
      )
    ).toBe(false);
  });

  it('retains the confirmed snapshot while an ordinary refresh is pending', async () => {
    response = attached();
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Attached · 1 tool')
    );
    let finish!: (value: GetSessionToolInventoryResponse) => void;
    response = new Promise((done) => {
      finish = done;
    });
    fireEvent.click(view.getByRole('button', { name: 'Refresh running tools' }));
    await waitFor(() =>
      expect(
        backend.request.mock.calls.filter(([method]) => method === 'session.getToolInventory')
          .length
      ).toBe(2)
    );
    expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Attached · 1 tool');
    await act(async () => {
      finish(closed);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(primaryStatus(view, 'Playwright').textContent).toMatch(/session not running/)
    );
  });

  it('does not present configured-only runtime servers as attached', async () => {
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(backend.request).toHaveBeenCalledWith('session.getToolInventory', { sessionId: 'one' })
    );
    expect(view.queryByText('configured-only')).toBeNull();
    expect(view.queryByText('Active in this session')).toBeNull();
    expect(primaryStatus(view, 'Playwright').textContent).toMatch(
      /not attached yet.*session not running/i
    );
  });

  it('shows actual attachment even when the current configured wrapper is off', async () => {
    response = attached();
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Attached · 1 tool')
    );
  });

  it('calls loaded Playwright instructions instructions, without certifying browser tools', async () => {
    response = { ...closed, state: 'observed', skills: ['playwright'], plugins: ['playwright'] };
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(primaryStatus(view, 'Playwright').textContent).toMatch(
        /Instructions loaded.*prerequisites unverified/
      )
    );
  });

  it('invalidates the open panel when its query ends and refreshes after reconnect', async () => {
    response = attached();
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Attached')
    );
    response = closed;
    await act(() => backend.event.get('session.toolInventory.changed')?.({ sessionId: 'one' }));
    await waitFor(() =>
      expect(primaryStatus(view, 'Playwright').textContent).toMatch(/session not running/i)
    );
    response = attached(2);
    await act(() => backend.connection?.('connected'));
    await waitFor(() =>
      expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Attached · 2 tools')
    );
  });

  it('ignores a late read from the previously displayed session', async () => {
    let finish!: (value: GetSessionToolInventoryResponse) => void;
    response = new Promise((done) => {
      finish = done;
    });
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(backend.request).toHaveBeenCalledWith('session.getToolInventory', { sessionId: 'one' })
    );
    response = attached(2);
    view.rerender(<ToolsModal isOpen onClose={() => {}} session={{ ...session, id: 'two' }} />);
    await waitFor(() =>
      expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Attached · 2 tools')
    );
    await act(async () => {
      finish(attached(1));
      await Promise.resolve();
    });
    expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Attached · 2 tools');
  });

  it.each([
    ['needs-auth', 'sign-in or consent required'],
    ['failed', 'connection failed'],
    ['pending', 'connecting'],
    ['disabled', 'server disabled'],
    ['unverified', 'could not be verified'],
  ] as const)('shows a plain reason for SDK status %s', async (status, reason) => {
    response = { ...attached(), mcpServers: [{ name: 'browser-alias', status, tools: null }] };
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain(reason)
    );
    expect(primaryStatus(view, 'Synthetic Browser').textContent).not.toContain('Attached ·');
  });

  it('does not describe a connected server with zero tools as tool availability', async () => {
    response = attached(0);
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Connected · 0 tools')
    );
  });

  it('can refresh an unverified provider without promising next-respawn attachment', async () => {
    response = { ...closed, state: 'unverified' };
    const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
    await waitFor(() =>
      expect(primaryStatus(view, 'Playwright').textContent).toMatch(/provider cannot confirm/i)
    );
    expect(view.queryByText(/next respawn/)).toBeNull();
    response = attached();
    fireEvent.click(view.getByRole('button', { name: 'Refresh running tools' }));
    await waitFor(() =>
      expect(primaryStatus(view, 'Synthetic Browser').textContent).toContain('Attached')
    );
  });
});

it('keeps legacy Advanced selectors from making a second attachment claim', async () => {
  const view = render(<ToolsModal isOpen onClose={() => {}} session={session} />);
  await waitFor(() =>
    expect(primaryStatus(view, 'Synthetic Browser').textContent).toMatch(/session not running/)
  );
  fireEvent.click(view.getByRole('button', { name: 'Advanced settings' }));
  expect(view.queryAllByText('Off · skill disabled — not injected')).toHaveLength(0);
  expect(view.getByText('Claude Code Preset')).toBeTruthy();
  expect(view.queryAllByRole('checkbox').length).toBeGreaterThan(0);
});

it('uses the canonical skill picker without a second Advanced skills group', async () => {
  const current = {
    ...session,
    config: { ...session.config, toolSelection: { version: 1 as const, choices: {} } },
  };
  const view = render(<ToolsModal isOpen onClose={() => {}} session={current} />);
  await view.findByRole('button', { name: 'Use here: Synthetic Browser' });
  fireEvent.click(view.getByRole('button', { name: 'Advanced settings' }));
  expect(view.queryByRole('button', { name: /^Skills \(/ })).toBeNull();
  expect(view.queryByRole('checkbox', { name: 'Synthetic Browser MCP', exact: true })).toBeNull();
  expect(view.getByRole('button', { name: 'Use here: Synthetic Browser' })).toBeTruthy();
  expect(view.getByText('Claude Code Preset')).toBeTruthy();
  expect(
    view.getByRole('checkbox', { name: 'User settings (~/.claude/settings.json)' })
  ).toBeTruthy();
});

it('saves advanced settings through the session configuration update', async () => {
  const previous = backend.request.getMockImplementation()!;
  backend.request.mockImplementation(async (name: string, input: unknown) => {
    if (name === 'session.update') return { success: true };
    return previous(name, input);
  });
  const onClose = vi.fn();
  const view = render(<ToolsModal isOpen onClose={onClose} session={session} />);
  fireEvent.click(view.getByText('Advanced settings'));
  fireEvent.click(view.getByRole('checkbox', { name: /Claude Code Preset/ }));
  fireEvent.click(view.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(backend.request).toHaveBeenCalledWith('session.update', {
    sessionId: 'one',
    config: { tools: { useClaudeCodePreset: false, disabledSkills: [] } },
  });
  expect(backend.request.mock.calls.some(([name]) => name === 'tools.save')).toBe(false);
});

it('preserves disabled skill IDs when saving advanced settings', async () => {
  const previous = backend.request.getMockImplementation()!;
  backend.request.mockImplementation(async (name: string, input: unknown) => {
    if (name === 'session.update') return { success: true };
    return previous(name, input);
  });
  const current = {
    ...session,
    config: { ...session.config, tools: { disabledSkills: ['missing-skill'] } },
  };
  const onClose = vi.fn();
  const view = render(<ToolsModal isOpen onClose={onClose} session={current} />);
  fireEvent.click(view.getByText('Advanced settings'));
  fireEvent.click(view.getByRole('checkbox', { name: /Claude Code Preset/ }));
  fireEvent.click(view.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(backend.request).toHaveBeenCalledWith('session.update', {
    sessionId: 'one',
    config: { tools: { useClaudeCodePreset: false, disabledSkills: ['missing-skill'] } },
  });
});
