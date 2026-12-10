import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityStart } from '../../../../src/lib/drivers/antigravity-start.ts';
import { withReplyLine } from '../../../../src/lib/messaging/session-reply.ts';
import { JsonRpcRequestTimeoutError } from '../../../../src/lib/process-json-rpc.ts';

const peer = vi.hoisted(() => ({
  created: vi.fn(),
  request: vi.fn(),
  respond: vi.fn(),
  notify: vi.fn(),
  close: vi.fn(),
}));
vi.mock('../../../../src/lib/process-json-rpc.ts', async (original) => ({
  ...(await original<typeof import('../../../../src/lib/process-json-rpc.ts')>()),
  ProcessJsonRpcTransport: class {
    constructor(options: unknown) {
      peer.created(options);
    }
    sendRequest = peer.request;
    sendResponse = peer.respond;
    sendNotification = peer.notify;
    close = peer.close;
  },
}));

const ref = { adapter: 'antigravity-cli', id: 'owned-1' };
const handshake = {
  result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } },
};

describe('createAntigravityStart.start', () => {
  let folder: string;
  let driver: ReturnType<typeof createAntigravityStart>;
  let written: unknown[];

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    folder = mkdtempSync(join(tmpdir(), 'antigravity-start-test-'));
    written = [];
    driver = createAntigravityStart(
      'agy',
      'fixture',
      ref.adapter,
      undefined,
      undefined,
      (session) => written.push(session)
    );
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: { sessionId: ref.id } });
  });

  afterEach(async () => {
    await driver.close();
    vi.useRealTimers();
    rmSync(folder, { recursive: true, force: true });
  });

  const start = (driver: ReturnType<typeof createAntigravityStart>, folder: string) =>
    driver.start({
      place: { machine: 'fixture', folder, name: 'Workspace' },
      title: 'Run',
      message: 'Hello',
    });

  it('keeps a turn over ten minutes running and saves it after completion', async () => {
    peer.request
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ result: { stopReason: 'end_turn' } }), 11 * 60_000);
          })
      )
      .mockResolvedValueOnce({ result: {} });

    expect(await start(driver, folder)).toMatchObject({
      ok: true,
      value: { ref, status: 'running' },
    });
    expect(peer.created).toHaveBeenCalledWith(
      expect.objectContaining({ requestTimeoutMs: 60 * 60_000 })
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await driver.status(ref)).toMatchObject({ ok: true, value: { status: 'running' } });
    expect(peer.close).not.toHaveBeenCalled();
    expect(written).toEqual([
      { id: ref.id, name: 'Run', status: 'running', lastActivityAt: expect.any(Number) },
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(await driver.status(ref)).toMatchObject({ ok: true, value: { status: 'done' } });
    expect(peer.request).toHaveBeenLastCalledWith('session/close', { sessionId: ref.id });
    expect(peer.close).toHaveBeenCalledOnce();
    expect(written.at(-1)).toMatchObject({ id: ref.id, name: 'Run', status: 'done' });
  });

  it('names its own session id in the start reply line', async () => {
    peer.request
      .mockResolvedValueOnce({ result: { stopReason: 'end_turn' } })
      .mockResolvedValueOnce({ result: {} });
    await driver.start({
      place: { machine: 'fixture', folder, name: 'Workspace' },
      title: 'Run',
      message: withReplyLine('Go.', 'session:neo%3Aroot', 'cli'),
    });
    expect(peer.request).toHaveBeenCalledWith(
      'session/prompt',
      {
        sessionId: ref.id,
        prompt: [
          {
            type: 'text',
            text: withReplyLine('Go.', 'session:neo%3Aroot', 'cli', 'antigravity-cli:owned-1'),
          },
        ],
      },
      expect.anything()
    );
  });

  it('reports when the turn reached its time limit', async () => {
    peer.request.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          const { requestTimeoutMs } = peer.created.mock.calls[0][0];
          setTimeout(
            () => reject(new JsonRpcRequestTimeoutError('session/prompt', requestTimeoutMs)),
            requestTimeoutMs
          );
        })
    );

    expect(await start(driver, folder)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const result = await driver.status(ref);
    expect(result).toMatchObject({ ok: true, value: { status: 'failed' } });
    expect(result.ok && result.value.turnEnds?.[0].message).toContain(
      'exceeded the 60-minute limit'
    );
    expect(peer.close).toHaveBeenCalledOnce();
    expect(written.at(-1)).toMatchObject({ id: ref.id, status: 'failed' });
  });

  it('reports an actual transport disconnection separately', async () => {
    peer.request.mockRejectedValueOnce(new Error('JSON-RPC process exited'));

    expect(await start(driver, folder)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    const result = await driver.status(ref);
    expect(result).toMatchObject({ ok: true, value: { status: 'failed' } });
    expect(result.ok && result.value.turnEnds?.[0].message).toContain(
      'disconnected during the turn'
    );
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it('answers permission requests through the reply-command gate', async () => {
    peer.request.mockReturnValueOnce(new Promise(() => {}));
    expect(await start(driver, folder)).toMatchObject({ ok: true });
    const { onRequest } = peer.created.mock.calls[0][0];
    const permission = (CommandLine: string) => ({
      toolCall: { kind: 'execute', rawInput: { CommandLine } },
      options: [{ optionId: 'allow', kind: 'allow_once' }],
    });

    onRequest({
      id: 7,
      method: 'session/request_permission',
      params: permission('hyperneo send session:a hi'),
    });
    onRequest({ id: 8, method: 'session/request_permission', params: permission('rm -rf ~') });

    expect(peer.respond).toHaveBeenCalledWith(7, {
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    expect(peer.respond).not.toHaveBeenCalledWith(8, expect.anything());
    expect(await driver.status(ref)).toMatchObject({ value: { status: 'needs_you' } });
  });
});

describe('createAntigravityStart permission questions', () => {
  let folder: string;
  let driver: ReturnType<typeof createAntigravityStart>;
  let written: unknown[];
  const allowed = { outcome: { outcome: 'selected', optionId: 'allow' } };
  const cancelled = { outcome: { outcome: 'cancelled' } };
  const ask = (id: number) =>
    peer.created.mock.lastCall![0].onRequest({
      id,
      method: 'session/request_permission',
      params: {
        sessionId: ref.id,
        toolCall: {
          toolCallId: `call-${id}`,
          kind: 'execute',
          title: 'Run command',
          rawInput: { CommandLine: 'rm -rf build' },
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });

  beforeEach(async () => {
    vi.resetAllMocks();
    folder = mkdtempSync(join(tmpdir(), 'antigravity-start-test-'));
    written = [];
    driver = createAntigravityStart(
      'agy',
      'fixture',
      ref.adapter,
      async (id) => (id === ref.id ? folder : undefined),
      undefined,
      (session) => written.push(session)
    );
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: { sessionId: ref.id } })
      .mockReturnValueOnce(new Promise(() => {}));
    await driver.start({
      place: { machine: 'fixture', folder, name: 'Workspace' },
      title: 'Run',
      message: 'Clean up',
    });
  });

  afterEach(async () => {
    await driver.close();
    rmSync(folder, { recursive: true, force: true });
  });

  it('holds a request the policy does not approve and asks Neo', async () => {
    ask(5);
    expect(peer.respond).not.toHaveBeenCalled();
    const held = await driver.status(ref);
    expect(held).toMatchObject({
      ok: true,
      value: { status: 'needs_you', turnQuestion: { actions: ['approve', 'deny'] } },
    });
    const text = held.ok ? held.value.turnQuestion!.text : '';
    expect(text).toContain('Run command');
    expect(text).toContain('rm -rf build');
    expect(text).toContain('Allow');
    expect(text).toContain('Deny');
    expect(written.at(-1)).toMatchObject({ id: ref.id, status: 'needs_you' });
  });

  it('allows the held request when the answer approves', async () => {
    ask(5);
    expect(await driver.send(ref, 'approve')).toEqual({ ok: true, value: { delivered: true } });
    expect(peer.respond).toHaveBeenCalledWith(5, allowed);
    expect(await driver.status(ref)).toMatchObject({ value: { status: 'running' } });
    expect(written.at(-1)).toMatchObject({ id: ref.id, status: 'running' });
    expect(peer.created).toHaveBeenCalledOnce();
  });

  it('keeps the request held for a scheduled wake and refuses to steer', async () => {
    ask(5);
    expect(
      await driver.send(ref, '<daemon-note kind="scheduled_wake">\nCheck CI\n</daemon-note>')
    ).toMatchObject({ ok: false, reason: 'busy', notSent: true });
    expect(await driver.steer(ref, 'Also do X')).toMatchObject({ ok: false, reason: 'busy' });
    expect(peer.respond).not.toHaveBeenCalled();
    expect(await driver.status(ref)).toMatchObject({ value: { status: 'needs_you' } });
  });

  it('cancels the held request on any other answer', async () => {
    ask(5);
    await driver.send(ref, 'The human answered "Approve the command?": 2 (deny).');
    expect(peer.respond).toHaveBeenCalledWith(5, cancelled);
  });

  it('cancels a held request when the turn is stopped', async () => {
    ask(5);
    void driver.stop(ref);
    await vi.waitFor(() => expect(peer.respond).toHaveBeenCalledWith(5, cancelled));
  });
});

describe('createAntigravityStart with a permission level', () => {
  let folder: string;
  let driver: ReturnType<typeof createAntigravityStart>;
  const modes = (currentValue: string) => ({
    configOptions: [
      {
        id: 'mode',
        category: 'mode',
        type: 'select',
        currentValue,
        options: [{ value: 'default' }, { value: 'accept-edits' }],
      },
    ],
  });
  const resumable = {
    result: {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
    },
  };
  const start = (permissionMode: 'acceptEdits' | 'auto' | 'bypassPermissions') =>
    driver.start({
      place: { machine: 'fixture', folder, name: 'Workspace' },
      title: 'Run',
      message: 'Hello',
      permissionMode,
    });
  const methods = () =>
    peer.request.mock.calls.map(([method, params]) =>
      method === 'session/set_config_option' ? `${method}:${params.value}` : method
    );

  beforeEach(() => {
    vi.resetAllMocks();
    folder = mkdtempSync(join(tmpdir(), 'antigravity-start-test-'));
    driver = createAntigravityStart('agy', 'fixture', ref.adapter, async (id) =>
      id === ref.id ? folder : undefined
    );
  });

  afterEach(async () => {
    await driver.close();
    rmSync(folder, { recursive: true, force: true });
  });

  it('offers every level', () => {
    expect(driver.permissionModes).toEqual(['bypassPermissions', 'acceptEdits', 'auto', 'default']);
  });

  it('sets the native mode before the first prompt and again when resumed', async () => {
    peer.request
      .mockResolvedValueOnce(resumable)
      .mockResolvedValueOnce({ result: { sessionId: ref.id, ...modes('default') } })
      .mockResolvedValueOnce({ result: modes('accept-edits') })
      .mockResolvedValueOnce({ result: { stopReason: 'end_turn' } })
      .mockResolvedValueOnce({ result: {} });
    expect(await start('acceptEdits')).toMatchObject({
      ok: true,
      value: { permissionMode: 'acceptEdits' },
    });
    await vi.waitFor(async () =>
      expect(await driver.status(ref)).toMatchObject({ value: { status: 'done' } })
    );

    peer.request
      .mockResolvedValueOnce(resumable)
      .mockResolvedValueOnce({ result: modes('default') })
      .mockResolvedValueOnce({ result: modes('accept-edits') })
      .mockReturnValueOnce(new Promise(() => {}));
    expect(await driver.send(ref, 'Next')).toMatchObject({ ok: true });
    expect(methods()).toEqual([
      'initialize',
      'session/new',
      'session/set_config_option:accept-edits',
      'session/prompt',
      'session/close',
      'initialize',
      'session/resume',
      'session/set_config_option:accept-edits',
      'session/prompt',
    ]);
  });

  it('refuses a mode the session does not offer without prompting', async () => {
    peer.request
      .mockResolvedValueOnce(resumable)
      .mockResolvedValueOnce({ result: { sessionId: ref.id, ...modes('default') } })
      .mockResolvedValueOnce({ result: {} });
    expect(await start('auto')).toMatchObject({
      ok: false,
      reason: 'unsupported',
      notSent: true,
    });
    expect(methods()).not.toContain('session/prompt');
  });

  it('allows every request in bypassPermissions', async () => {
    peer.request
      .mockResolvedValueOnce(resumable)
      .mockResolvedValueOnce({ result: { sessionId: ref.id, ...modes('default') } })
      .mockReturnValueOnce(new Promise(() => {}));
    expect(await start('bypassPermissions')).toMatchObject({ ok: true });
    expect(methods()).not.toContain('session/set_config_option');
    peer.created.mock.lastCall![0].onRequest({
      id: 9,
      method: 'session/request_permission',
      params: {
        toolCall: { kind: 'edit' },
        options: [{ optionId: 'allow', kind: 'allow_once' }],
      },
    });
    expect(peer.respond).toHaveBeenCalledWith(9, {
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
  });
});
