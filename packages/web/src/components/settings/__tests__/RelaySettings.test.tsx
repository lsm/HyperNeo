import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, waitFor, fireEvent } from '@testing-library/preact';

const { mockRequest } = vi.hoisted(() => ({ mockRequest: vi.fn() }));

vi.mock('../../../lib/connection-manager', () => ({
  connectionManager: { getHubIfConnected: () => ({ request: mockRequest }) },
}));

import { RelaySettings } from '../RelaySettings.tsx';

const url = 'https://relay.test/oauth/authorize?state=proof';

function daemon(status: object, start: object = { kind: 'authorization', url }) {
  let current: Record<string, unknown> = { kind: 'status', local: true, ...status };
  mockRequest.mockImplementation(async (_method: string, params: { input: { action: string } }) => {
    if (params.input.action === 'status') return current;
    if (start && 'url' in start) current = { ...current, state: 'authorizing' };
    return start;
  });
}

async function turnOn() {
  fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
}

const state = () => screen.getByRole('status').textContent;

describe('RelaySettings', () => {
  const open = vi.fn();

  beforeEach(() => {
    mockRequest.mockReset();
    open.mockReset();
    vi.stubGlobal('open', open);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it('shows Off with one button when signed out', async () => {
    daemon({ state: 'signed-out' });
    render(<RelaySettings />);

    await screen.findByRole('button', { name: 'Turn on' });
    expect(state()).toBe('Off');
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('opens sign-in in the system browser from the desktop app, without a window', async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
    daemon({ state: 'signed-out' });
    render(<RelaySettings />);

    await turnOn();

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('plugin:shell|open', { path: url }));
    expect(open).not.toHaveBeenCalled();
  });

  it('opens sign-in in a new tab in a browser and keeps a link to it', async () => {
    const tab = { location: { href: '' }, close: vi.fn() };
    open.mockReturnValue(tab);
    daemon({ state: 'signed-out' });
    render(<RelaySettings />);

    await turnOn();

    await waitFor(() => expect(tab.location.href).toBe(url));
    expect(open).toHaveBeenCalledWith('about:blank', '_blank');
    const link = await screen.findByRole(
      'link',
      { name: 'Open the sign-in page' },
      { timeout: 2000 }
    );
    expect(link.getAttribute('href')).toBe(url);
    expect(state()).toBe('Off');
  });

  it('closes the tab and says why when sign-in cannot start', async () => {
    const tab = { location: { href: '' }, close: vi.fn() };
    open.mockReturnValue(tab);
    daemon({ state: 'signed-out' }, { kind: 'refused', detail: 'Not available here.' });
    render(<RelaySettings />);

    await turnOn();

    await screen.findByText('Not available here.');
    expect(tab.close).toHaveBeenCalled();
    expect(state()).toBe('Off');
  });

  it.each(['signed-out', 'authorizing'])(
    'sends a page from another computer to that computer, with no command, when %s',
    async (connection) => {
      daemon({ state: connection, local: false });
      render(<RelaySettings />);

      await screen.findByText('Turn it on in HyperNeo on the computer it runs on.');
      expect(state()).toBe('Off');
      expect(screen.queryByRole('button')).toBeNull();
      expect(document.body.textContent).not.toContain('hyperneo remote');
    }
  );

  it.each(['connected', 'connecting', 'retrying', 'offline'])(
    'shows On without a button when %s',
    async (connection) => {
      daemon({ state: connection });
      render(<RelaySettings />);

      await waitFor(() => expect(state()).toBe('On'));
      expect(screen.queryByRole('button')).toBeNull();
    }
  );
});
