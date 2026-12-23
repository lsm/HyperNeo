import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, waitFor, fireEvent, within } from '@testing-library/preact';

const { mockRequest, mockToastError, mockToastSuccess } = vi.hoisted(() => ({
  mockRequest: vi.fn(),
  mockToastError: vi.fn(),
  mockToastSuccess: vi.fn(),
}));

vi.mock('../../../lib/connection-manager', () => ({
  connectionManager: {
    getHubIfConnected: () => ({ request: mockRequest }),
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

import {
  type AttachedDaemon,
  RemoteDaemonsSettings,
  validateAttachForm,
} from '../RemoteDaemonsSettings.tsx';

interface Invocation {
  name: string;
  input: unknown;
}

function attachmentInvocations(): Invocation[] {
  return mockRequest.mock.calls
    .filter(([method]) => method === 'operation.invoke')
    .map(([, params]) => params as Invocation)
    .filter(({ name }) => name !== 'daemon.relay');
}

function attached(daemonId: string, url: string) {
  return { daemonId, url, addressExample: `daemon:${daemonId}::session:<sessionId>` };
}

function mockDaemonOperations(respond: (params: Invocation) => unknown) {
  mockRequest.mockImplementation(async (_method: string, params: Invocation) => {
    if (params.name === 'daemon.relay') {
      return { kind: 'status', state: 'signed-out', local: true };
    }
    return respond(params);
  });
}

function respondWith(listPages: AttachedDaemon[][]) {
  let listCall = 0;
  mockDaemonOperations((params) => {
    if (params.name === 'daemon.list') {
      const daemons = listPages[Math.min(listCall, listPages.length - 1)] ?? [];
      listCall += 1;
      return { kind: 'listed', daemons };
    }
    if (params.name === 'daemon.attach') {
      return { kind: 'attached', daemonId: (params.input as { daemonId: string }).daemonId };
    }
    if (params.name === 'daemon.probe') {
      return { kind: 'reachable', url: (params.input as { url: string }).url };
    }
    return { kind: 'detached', daemonId: (params.input as { daemonId: string }).daemonId };
  });
}

function typeForm(daemonId: string, url: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Attach daemon' }));
  fireEvent.input(screen.getByLabelText('Name'), { target: { value: daemonId } });
  fireEvent.input(screen.getByLabelText('Address'), { target: { value: url } });
}

describe('validateAttachForm', () => {
  it('accepts a ws:// endpoint under a simple id', () => {
    expect(validateAttachForm('staging', 'ws://127.0.0.1:8484/ws')).toBeNull();
    expect(validateAttachForm('a.b_c-1', 'wss://host/ws')).toBeNull();
  });

  it('rejects an empty id, a punctuation-led id and a non-websocket URL', () => {
    expect(validateAttachForm('', 'ws://host/ws')).toBe('Name is required');
    expect(validateAttachForm('-nope', 'ws://host/ws')).toContain('Name must start with');
    expect(validateAttachForm('ok', 'https://host/ws')).toContain('ws:// or wss://');
  });
});

describe('RemoteDaemonsSettings', () => {
  beforeEach(() => {
    mockRequest.mockReset();
    mockToastError.mockReset();
    mockToastSuccess.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('lists the daemons the daemon reports as attached', async () => {
    respondWith([[attached('b', 'ws://127.0.0.1:9/ws'), attached('c', 'wss://elsewhere.test/ws')]]);

    render(<RemoteDaemonsSettings />);

    await waitFor(() => expect(screen.getByText('b')).toBeTruthy());
    expect(screen.getByText('ws://127.0.0.1:9/ws')).toBeTruthy();
    expect(screen.getByText('c')).toBeTruthy();
    expect(screen.getByText('daemon:c::session:<sessionId>')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Not signed in');
    expect(mockRequest).toHaveBeenCalledWith('operation.invoke', {
      name: 'daemon.relay',
      input: { action: 'status' },
    });
    expect(attachmentInvocations()[0]).toEqual({ name: 'daemon.list', input: {} });
  });

  it('says that attachments are restored after a daemon restart', async () => {
    respondWith([[]]);

    render(<RemoteDaemonsSettings />);

    await waitFor(() => expect(screen.getByText('No remote daemons attached.')).toBeTruthy());
    expect(document.body.textContent).toContain('Connections are kept after a restart.');
  });

  it('attaches what the form holds and shows the daemon in the refreshed list', async () => {
    respondWith([[], [attached('staging', 'ws://staging.test:8484/ws')]]);

    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('No remote daemons attached.')).toBeTruthy());

    typeForm('staging', 'ws://staging.test:8484/ws');
    fireEvent.click(screen.getByText('Attach'));

    await waitFor(() => expect(screen.getByText('staging')).toBeTruthy());
    expect(attachmentInvocations()[1]).toEqual({
      name: 'daemon.attach',
      input: { daemonId: 'staging', url: 'ws://staging.test:8484/ws' },
    });
    expect(mockToastSuccess).toHaveBeenCalledWith("Attached 'staging'");
  });

  it('sends the pairing code entered in the attach form', async () => {
    respondWith([[]]);
    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('No remote daemons attached.')).toBeTruthy());
    typeForm('staging', 'ws://staging.test/ws');
    fireEvent.input(screen.getByLabelText('Pairing code (optional)'), {
      target: { value: '  ABC-123  ' },
    });
    fireEvent.click(screen.getByText('Attach'));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    expect(attachmentInvocations()[1]).toEqual({
      name: 'daemon.attach',
      input: { daemonId: 'staging', url: 'ws://staging.test/ws', code: 'ABC-123' },
    });
  });

  it('tests the form URL without attaching it', async () => {
    respondWith([[]]);

    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('No remote daemons attached.')).toBeTruthy());

    typeForm('staging', 'ws://staging.test:8484/ws');
    fireEvent.click(screen.getByText('Test'));

    await waitFor(() =>
      expect(mockToastSuccess).toHaveBeenCalledWith('Remote daemon is reachable')
    );
    expect(attachmentInvocations()[1]).toEqual({
      name: 'daemon.probe',
      input: { url: 'ws://staging.test:8484/ws' },
    });
    expect(attachmentInvocations().map(({ name }) => name)).toEqual([
      'daemon.list',
      'daemon.probe',
    ]);
  });

  it('shows the probe failure reason', async () => {
    mockDaemonOperations((params) =>
      params.name === 'daemon.list'
        ? { kind: 'listed', daemons: [] }
        : { kind: 'unreachable', url: 'ws://bad.test/ws', reason: 'connection refused' }
    );

    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('No remote daemons attached.')).toBeTruthy());

    typeForm('bad', 'ws://bad.test/ws');
    fireEvent.click(screen.getByText('Test'));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('connection refused'));
  });

  it('refuses a non-websocket URL in the form without reaching the daemon', async () => {
    respondWith([[]]);

    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('No remote daemons attached.')).toBeTruthy());

    typeForm('staging', 'http://staging.test');
    fireEvent.click(screen.getByText('Attach'));

    await waitFor(() =>
      expect(screen.getByText('Address must start with ws:// or wss://')).toBeTruthy()
    );
    expect(attachmentInvocations().map(({ name }) => name)).toEqual(['daemon.list']);
  });

  it('detaches the daemon on the row and drops it from the refreshed list', async () => {
    respondWith([[attached('b', 'ws://127.0.0.1:9/ws')], []]);

    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('b')).toBeTruthy());

    fireEvent.click(screen.getByText('Detach'));

    await waitFor(() => expect(screen.getByText('No remote daemons attached.')).toBeTruthy());
    expect(attachmentInvocations()[1]).toEqual({ name: 'daemon.detach', input: { daemonId: 'b' } });
    expect(screen.queryByText('ws://127.0.0.1:9/ws')).toBeNull();
  });

  it('surfaces a rejection from the daemon instead of pretending the daemon attached', async () => {
    mockDaemonOperations((params) =>
      params.name === 'daemon.list'
        ? { kind: 'listed', daemons: [] }
        : { kind: 'rejected', reason: 'restricted to the RPC door' }
    );

    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('No remote daemons attached.')).toBeTruthy());

    typeForm('staging', 'ws://staging.test/ws');
    fireEvent.click(screen.getByText('Attach'));

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('restricted to the RPC door')
    );
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it('edits a paired daemon in place inside its row, not in a dialog', async () => {
    const first = { ...attached('a', 'ws://a.test/ws'), paired: true as const };
    const second = { ...attached('b', 'ws://b.test/ws'), paired: true as const };
    respondWith([
      [first, second],
      [first, { ...second, displayName: 'Renamed', url: 'ws://b2.test/ws' }],
    ]);
    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('b')).toBeTruthy());

    fireEvent.click(screen.getAllByText('Edit')[1]);

    const panel = screen.getByRole('region', { name: 'Edit remote daemon' });
    const rows = screen.getByText('ws://b.test/ws').closest('.st-group')?.children;
    expect(rows?.[1].contains(panel)).toBe(true);
    expect(rows?.[0].contains(panel)).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.input(within(panel).getByLabelText('Name'), { target: { value: 'Renamed' } });
    fireEvent.input(within(panel).getByLabelText('Address'), {
      target: { value: 'ws://b2.test/ws' },
    });
    fireEvent.click(within(panel).getByText('Save'));

    await waitFor(() => expect(screen.getByText('Renamed')).toBeTruthy());
    expect(screen.queryByRole('region', { name: 'Edit remote daemon' })).toBeNull();
    expect(attachmentInvocations()[1]).toEqual({
      name: 'daemon.attach',
      input: { daemonId: 'b', url: 'ws://b2.test/ws', edit: { displayName: 'Renamed' } },
    });
  });

  it('collapses the inline daemon editor on Escape without saving', async () => {
    respondWith([[{ ...attached('b', 'ws://b.test/ws'), paired: true as const }]]);
    render(<RemoteDaemonsSettings />);
    await waitFor(() => expect(screen.getByText('b')).toBeTruthy());

    fireEvent.click(screen.getByText('Edit'));
    const panel = screen.getByRole('region', { name: 'Edit remote daemon' });
    fireEvent.keyDown(within(panel).getByLabelText('Name'), { key: 'Escape' });

    expect(screen.queryByRole('region', { name: 'Edit remote daemon' })).toBeNull();
    expect(attachmentInvocations().map(({ name }) => name)).toEqual(['daemon.list']);
  });
});
