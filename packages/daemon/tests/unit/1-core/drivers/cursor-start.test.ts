import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCursorStart,
  cursorPermissionOutcome,
} from '../../../../src/lib/drivers/cursor-start.ts';
import { withReplyLine } from '../../../../src/lib/messaging/session-reply.ts';

type Options = {
  onNotification: (frame: { method: string; params: unknown }) => void;
  onRequest: (frame: { id: number; method: string; params: unknown }) => void;
};
const peer = vi.hoisted(() => ({
  created: vi.fn(),
  respond: vi.fn(),
  request: vi.fn(),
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
    sendNotification = peer.notify;
    sendResponse = peer.respond;
    close = peer.close;
  },
}));

const ref = { adapter: 'cursor-cli', id: 'cursor-1' };
const handshake = { result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } };
const chunk = (text: string) => ({
  method: 'session/update',
  params: {
    sessionId: ref.id,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  },
});
const emit = (text: string) =>
  (peer.created.mock.lastCall![0] as Options).onNotification(chunk(text));

function useDriver() {
  const fixture = {} as {
    folder: string;
    driver: ReturnType<typeof createCursorStart>;
    written: unknown[];
  };
  beforeEach(() => {
    vi.resetAllMocks();
    fixture.folder = mkdtempSync(join(tmpdir(), 'cursor-start-test-'));
    fixture.written = [];
    fixture.driver = createCursorStart(
      'cursor-agent',
      'fixture',
      ref.adapter,
      async (id) => (id === ref.id ? fixture.folder : undefined),
      (session) => fixture.written.push(session)
    );
  });

  afterEach(async () => {
    await fixture.driver.close();
    rmSync(fixture.folder, { recursive: true, force: true });
  });
  return fixture;
}

describe('createCursorStart.start', () => {
  const fixture = useDriver();

  it('starts a session and records the agent reply', async () => {
    let finish!: (value: unknown) => void;
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: { sessionId: ref.id } })
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

    const started = await fixture.driver.start({
      place: { machine: 'fixture', folder: fixture.folder, name: 'Workspace' },
      title: 'Run',
      message: 'Hello',
    });
    expect(started).toMatchObject({ ok: true, value: { ref, status: 'running' } });
    expect(peer.created).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'cursor-agent',
        args: ['acp'],
        cwd: fixture.folder,
      })
    );
    expect(peer.request).toHaveBeenNthCalledWith(2, 'session/new', {
      cwd: fixture.folder,
      mcpServers: [],
    });

    emit('PO');
    emit('NG');
    finish({ result: { stopReason: 'end_turn' } });
    await vi.waitFor(async () =>
      expect(await fixture.driver.status(ref)).toMatchObject({
        ok: true,
        value: { status: 'done', lastReply: 'PONG' },
      })
    );
    expect(peer.close).toHaveBeenCalledOnce();
    expect(fixture.written).toEqual([
      { id: ref.id, name: 'Run', status: 'running', lastActivityAt: expect.any(Number) },
      { id: ref.id, name: 'Run', status: 'done', lastActivityAt: expect.any(Number) },
    ]);
  });

  it('names its own session id in the start reply line', async () => {
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: { sessionId: ref.id } })
      .mockReturnValueOnce(new Promise(() => {}));

    await fixture.driver.start({
      place: { machine: 'fixture', folder: fixture.folder, name: 'Workspace' },
      title: 'Run',
      message: withReplyLine('Go.', 'session:neo%3Aroot', 'cli'),
    });
    expect(peer.request).toHaveBeenNthCalledWith(
      3,
      'session/prompt',
      {
        sessionId: ref.id,
        prompt: [
          {
            type: 'text',
            text: withReplyLine('Go.', 'session:neo%3Aroot', 'cli', 'cursor-cli:cursor-1'),
          },
        ],
      },
      expect.anything()
    );
  });

  it('tells the user to sign in when Cursor requires authentication', async () => {
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ error: { code: -32000, message: 'Authentication required' } });

    const started = await fixture.driver.start({
      place: { machine: 'fixture', folder: fixture.folder, name: 'Workspace' },
      title: 'Run',
      message: 'Hello',
    });
    expect(started).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(!started.ok && started.detail).toContain('cursor-agent login');
    expect(peer.close).toHaveBeenCalledOnce();
  });
});

const select = (id: string, category: string, currentValue: string, values: string[]) => ({
  id,
  category,
  type: 'select',
  currentValue,
  options: values.map((value) => ({ value, name: value.toUpperCase() })),
});
const models = (current: string) =>
  select('model', 'model', current, ['default', 'claude-opus-5-5', 'gpt-5.5']);
const efforts = (current: string) =>
  select('effort', 'thought_level', current, ['low', 'medium', 'high']);
const created = { result: { sessionId: ref.id, configOptions: [models('default')] } };

describe('createCursorStart.start with model and effort', () => {
  const fixture = useDriver();
  const start = (model?: string, effort?: string) =>
    fixture.driver.start({
      place: { machine: 'fixture', folder: fixture.folder, name: 'Workspace' },
      title: 'Run',
      message: 'Hello',
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });

  it('sets the model, then its effort, before the first prompt and reports both', async () => {
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce(created)
      .mockResolvedValueOnce({
        result: { configOptions: [models('claude-opus-5-5'), efforts('medium')] },
      })
      .mockResolvedValueOnce({
        result: { configOptions: [models('claude-opus-5-5'), efforts('high')] },
      })
      .mockReturnValueOnce(new Promise(() => {}));

    const started = await start('Claude-Opus-5-5', 'HIGH');
    expect(started).toMatchObject({
      ok: true,
      value: { ref, model: 'claude-opus-5-5', effort: 'high' },
    });
    expect(peer.request).toHaveBeenNthCalledWith(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { _meta: { parameterizedModelPicker: true } },
    });
    expect(peer.request).toHaveBeenNthCalledWith(3, 'session/set_config_option', {
      sessionId: ref.id,
      configId: 'model',
      value: 'claude-opus-5-5',
    });
    expect(peer.request).toHaveBeenNthCalledWith(4, 'session/set_config_option', {
      sessionId: ref.id,
      configId: 'effort',
      value: 'high',
    });
    expect(peer.request.mock.calls[4]?.[0]).toBe('session/prompt');
    expect(await fixture.driver.status(ref)).toMatchObject({
      ok: true,
      value: { model: 'claude-opus-5-5', effort: 'high' },
    });
  });

  it('refuses an effort the chosen model does not offer and restores the model', async () => {
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce(created)
      .mockResolvedValueOnce({
        result: { configOptions: [models('claude-opus-5-5'), efforts('medium')] },
      })
      .mockResolvedValueOnce({ result: { configOptions: [models('default')] } });

    const started = await start('claude-opus-5-5', 'max');
    expect(started).toMatchObject({ ok: false, reason: 'unsupported_effort', notSent: true });
    expect(peer.request).toHaveBeenCalledTimes(4);
    expect(peer.request.mock.calls[3]).toEqual([
      'session/set_config_option',
      { sessionId: ref.id, configId: 'model', value: 'default' },
    ]);
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it('restores applied options when configuration times out', async () => {
    vi.useFakeTimers();
    try {
      const configuring = Promise.withResolvers<void>();
      peer.request
        .mockResolvedValueOnce(handshake)
        .mockResolvedValueOnce(created)
        .mockResolvedValueOnce({
          result: { configOptions: [models('claude-opus-5-5'), efforts('medium')] },
        })
        .mockImplementationOnce(() => {
          configuring.resolve();
          return new Promise(() => {});
        })
        .mockResolvedValue({ result: { configOptions: [models('default')] } });

      const started = start('claude-opus-5-5', 'high');
      await configuring.promise;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await started).toMatchObject({ ok: false, reason: 'unreachable', notSent: true });
      expect(peer.request.mock.calls.slice(4).map(([, params]) => params)).toEqual([
        { sessionId: ref.id, configId: 'effort', value: 'medium' },
        { sessionId: ref.id, configId: 'model', value: 'default' },
      ]);
      expect(peer.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a model Cursor does not offer without prompting', async () => {
    peer.request.mockResolvedValueOnce(handshake).mockResolvedValueOnce(created);

    expect(await start('claude-opus-9')).toMatchObject({
      ok: false,
      reason: 'unsupported_model',
      notSent: true,
    });
    expect(peer.request).toHaveBeenCalledTimes(2);
  });

  it('stops before prompting when Cursor does not confirm the model', async () => {
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce(created)
      .mockResolvedValueOnce({ result: { configOptions: [models('default')] } })
      .mockResolvedValueOnce({ result: { configOptions: [models('default')] } });

    expect(await start('gpt-5.5')).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      notSent: true,
    });
    expect(peer.request).toHaveBeenCalledTimes(4);
    expect(peer.request.mock.calls[3]?.[1]).toEqual({
      sessionId: ref.id,
      configId: 'model',
      value: 'default',
    });
    expect(peer.close).toHaveBeenCalledOnce();
  });
});

describe('createCursorStart.send', () => {
  const fixture = useDriver();

  it('loads an owned session and ignores replayed history', async () => {
    let finish!: (value: unknown) => void;
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockImplementationOnce(async () => {
        emit('old reply');
        return { result: {} };
      })
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

    const sent = await fixture.driver.send(ref, 'Next');
    expect(sent).toMatchObject({ ok: true, value: { unconfirmed: true } });
    expect(peer.request).toHaveBeenNthCalledWith(2, 'session/load', {
      cwd: fixture.folder,
      mcpServers: [],
      sessionId: ref.id,
    });

    emit('new reply');
    finish({ result: { stopReason: 'end_turn' } });
    const receipt = sent.ok ? sent.value.receipt : undefined;
    await vi.waitFor(async () =>
      expect(await fixture.driver.status(ref, undefined, receipt)).toMatchObject({
        ok: true,
        value: {
          lastReply: 'new reply',
          inputEvidence: { state: 'observed', exchange: [{ text: 'Next' }, { text: 'new reply' }] },
        },
      })
    );
  });

  it('does not allow a command announced only by replayed history', async () => {
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockImplementationOnce(async () => {
        (peer.created.mock.lastCall![0] as Options).onNotification({
          method: 'session/update',
          params: {
            sessionId: ref.id,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'old-call',
              rawInput: { command: 'hyperneo send s-1 --from cursor-cli:cursor-1 Done' },
            },
          },
        });
        return { result: {} };
      })
      .mockReturnValueOnce(new Promise(() => {}));

    await fixture.driver.send(ref, 'Next');
    (peer.created.mock.lastCall![0] as Options).onRequest({
      id: 7,
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'old-call', kind: 'execute' },
        options: [{ optionId: 'allow-once', kind: 'allow_once' }],
      },
    });
    expect(peer.respond).not.toHaveBeenCalled();
    expect(await fixture.driver.status(ref)).toMatchObject({ value: { status: 'needs_you' } });
  });

  it('refuses sessions HyperNeo did not start', async () => {
    expect(await fixture.driver.send({ ...ref, id: 'other' }, 'Hi')).toMatchObject({
      ok: false,
      reason: 'not_started_by_us',
    });
    expect(peer.created).not.toHaveBeenCalled();
  });
});

describe('createCursorStart.stop', () => {
  const fixture = useDriver();

  it('cancels the running prompt on stop', async () => {
    let finish!: (value: unknown) => void;
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: { sessionId: ref.id } })
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await fixture.driver.start({
      place: { machine: 'fixture', folder: fixture.folder, name: 'Workspace' },
      title: 'Run',
      message: 'Hello',
    });

    const stopping = fixture.driver.stop(ref);
    expect(peer.notify).toHaveBeenCalledWith('session/cancel', { sessionId: ref.id });
    finish({ result: { stopReason: 'cancelled' } });
    expect(await stopping).toEqual({ ok: true, value: { stopped: true } });
    await vi.waitFor(() =>
      expect(fixture.written.at(-1)).toMatchObject({ id: ref.id, status: 'stopped' })
    );
  });
});

describe('createCursorStart.steer', () => {
  const fixture = useDriver();
  const prompts: ((value: unknown) => void)[] = [];
  const promptEnded = (call: number) =>
    (peer.request.mock.calls[call]![2] as { onResponseFrame: () => void }).onResponseFrame();

  beforeEach(async () => {
    prompts.length = 0;
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: { sessionId: ref.id } })
      .mockImplementation(() => new Promise((resolve) => prompts.push(resolve)));
    await fixture.driver.start({
      place: { machine: 'fixture', folder: fixture.folder, name: 'Workspace' },
      title: 'Run',
      message: 'Count to 600',
    });
  });

  it('interrupts the running turn and reports only the new reply', async () => {
    emit('1\n2\n');
    const sent = await fixture.driver.steer(ref, 'Reply PINEAPPLE');
    expect(sent).toMatchObject({ ok: true, value: { delivered: false, unconfirmed: true } });
    expect(peer.created).toHaveBeenCalledOnce();
    expect(peer.request).toHaveBeenNthCalledWith(
      4,
      'session/prompt',
      { sessionId: ref.id, prompt: [{ type: 'text', text: 'Reply PINEAPPLE' }] },
      expect.anything()
    );

    emit('3\n');
    promptEnded(2);
    prompts[0]!({ result: { stopReason: 'cancelled' } });
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(await fixture.driver.status(ref)).toMatchObject({
      ok: true,
      value: { status: 'running' },
    });
    expect(peer.close).not.toHaveBeenCalled();

    emit('PINEAPPLE');
    promptEnded(3);
    prompts[1]!({ result: { stopReason: 'end_turn' } });
    const receipt = sent.ok ? sent.value.receipt : undefined;
    await vi.waitFor(async () =>
      expect(await fixture.driver.status(ref, undefined, receipt)).toMatchObject({
        ok: true,
        value: {
          status: 'done',
          lastReply: 'PINEAPPLE',
          inputEvidence: {
            state: 'observed',
            exchange: [{ text: 'Reply PINEAPPLE' }, { text: 'PINEAPPLE' }],
          },
        },
      })
    );
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it('stops the steering prompt when the session is stopped', async () => {
    await fixture.driver.steer(ref, 'Reply PINEAPPLE');
    promptEnded(2);
    prompts[0]!({ result: { stopReason: 'cancelled' } });

    const stopping = fixture.driver.stop(ref);
    expect(peer.notify).toHaveBeenCalledWith('session/cancel', { sessionId: ref.id });
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    prompts[1]!({ result: { stopReason: 'cancelled' } });
    expect(await stopping).toEqual({ ok: true, value: { stopped: true } });
  });

  it('refuses a second steer while the first is still running', async () => {
    await fixture.driver.steer(ref, 'First');
    expect(await fixture.driver.steer(ref, 'Second')).toMatchObject({
      ok: false,
      reason: 'busy',
    });
    expect(peer.request).toHaveBeenCalledTimes(4);
  });

  it('refuses when the turn has already ended', async () => {
    promptEnded(2);
    prompts[0]!({ result: { stopReason: 'end_turn' } });
    await vi.waitFor(async () =>
      expect(await fixture.driver.status(ref)).toMatchObject({ value: { status: 'done' } })
    );
    expect(await fixture.driver.steer(ref, 'Late')).toMatchObject({
      ok: false,
      reason: 'not_open',
    });
    expect(await fixture.driver.steer({ ...ref, id: 'other' }, 'Hi')).toMatchObject({
      ok: false,
      reason: 'not_open',
    });
    expect(peer.request).toHaveBeenCalledTimes(3);
  });
});

describe('cursorPermissionOutcome', () => {
  const ask = (options = [{ optionId: 'allow-once', kind: 'allow_once' }]) => ({
    toolCall: { toolCallId: 'call-1', kind: 'execute' },
    options: [{ optionId: 'allow-always', kind: 'allow_always' }, ...options],
  });
  const ran = (command: string) => new Map([['call-1', command]]);

  it('allows the hyperneo send reply command once', () => {
    expect(
      cursorPermissionOutcome(
        ask(),
        ran('hyperneo send s-1 --from cursor-cli:c-1 --kind done Done')
      )
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  });

  it('cancels a command other than hyperneo send', () => {
    expect(cursorPermissionOutcome(ask(), ran('touch denied.txt'))).toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });

  it('cancels a tool call that is not a shell command', () => {
    expect(
      cursorPermissionOutcome(
        { ...ask(), toolCall: { toolCallId: 'call-1', kind: 'edit' } },
        ran('hyperneo send s-1 hi')
      )
    ).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('cancels a tool call whose command was never announced', () => {
    expect(cursorPermissionOutcome(ask(), new Map())).toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });

  it('cancels when no allow-once option is offered', () => {
    expect(cursorPermissionOutcome(ask([]), ran('hyperneo send s-1 hi'))).toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });
});

describe('createCursorStart with a permission level', () => {
  const fixture = useDriver();
  const answer = (id: number, kind: string) => {
    (peer.created.mock.lastCall![0] as Options).onRequest({
      id,
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: `call-${id}`, kind },
        options: [{ optionId: 'allow-once', kind: 'allow_once' }],
      },
    });
    return peer.respond.mock.calls.find(([responded]) => responded === id)?.[1];
  };
  const allowed = { outcome: { outcome: 'selected', optionId: 'allow-once' } };
  const cancelled = { outcome: { outcome: 'cancelled' } };
  const start = (permissionMode: 'bypassPermissions' | 'acceptEdits', ended = true) => {
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: { sessionId: ref.id } })
      .mockReturnValueOnce(
        ended ? Promise.resolve({ result: { stopReason: 'end_turn' } }) : new Promise(() => {})
      );
    return fixture.driver.start({
      place: { machine: 'fixture', folder: fixture.folder, name: 'Workspace' },
      title: 'Run',
      message: 'Hello',
      permissionMode,
    });
  };

  it('offers only the levels it can answer itself', () => {
    expect(fixture.driver.permissionModes).toEqual(['bypassPermissions', 'acceptEdits']);
  });

  it('allows every request in bypassPermissions and keeps the level on the next send', async () => {
    expect(await start('bypassPermissions')).toMatchObject({
      ok: true,
      value: { permissionMode: 'bypassPermissions' },
    });
    expect(answer(1, 'execute')).toEqual(allowed);
    expect(answer(2, 'edit')).toEqual(allowed);
    await vi.waitFor(async () =>
      expect(await fixture.driver.status(ref)).toMatchObject({ value: { status: 'done' } })
    );

    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: {} })
      .mockReturnValueOnce(new Promise(() => {}));
    expect(await fixture.driver.send(ref, 'Next')).toMatchObject({ ok: true });
    expect(answer(3, 'execute')).toEqual(allowed);
  });

  it('allows edits but not commands in acceptEdits', async () => {
    expect(await start('acceptEdits', false)).toMatchObject({
      ok: true,
      value: { permissionMode: 'acceptEdits' },
    });
    expect(answer(1, 'edit')).toEqual(allowed);
    expect(answer(2, 'execute')).toBeUndefined();
    expect(await fixture.driver.status(ref)).toMatchObject({ value: { status: 'needs_you' } });
    expect(await fixture.driver.send(ref, 'deny')).toEqual({
      ok: true,
      value: { delivered: true },
    });
    expect(peer.respond).toHaveBeenLastCalledWith(2, cancelled);
  });
});

describe('createCursorStart permission questions', () => {
  const fixture = useDriver();
  const allowed = { outcome: { outcome: 'selected', optionId: 'allow-once' } };
  const cancelled = { outcome: { outcome: 'cancelled' } };
  const ask = (id: number) =>
    (peer.created.mock.lastCall![0] as Options).onRequest({
      id,
      method: 'session/request_permission',
      params: {
        sessionId: ref.id,
        toolCall: { toolCallId: `call-${id}`, kind: 'execute', title: 'rm -rf build' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  const answered = (choice: string) =>
    `[worker-answer:k]\nThe human answered "Approve rm -rf build?": ${choice}.`;

  beforeEach(async () => {
    peer.request
      .mockResolvedValueOnce(handshake)
      .mockResolvedValueOnce({ result: { sessionId: ref.id } })
      .mockReturnValueOnce(new Promise(() => {}));
    await fixture.driver.start({
      place: { machine: 'fixture', folder: fixture.folder, name: 'Workspace' },
      title: 'Run',
      message: 'Clean up',
    });
  });

  it('holds a request the policy does not approve and asks Neo', async () => {
    ask(5);
    expect(peer.respond).not.toHaveBeenCalled();
    const held = await fixture.driver.status(ref);
    expect(held).toMatchObject({
      ok: true,
      value: {
        status: 'needs_you',
        turnQuestion: { id: expect.any(String), actions: ['approve', 'deny'] },
      },
    });
    const text = held.ok ? held.value.turnQuestion!.text : '';
    expect(text).toContain('rm -rf build');
    expect(text).toContain('Allow once');
    expect(text).toContain('Reject');
    expect(fixture.written.at(-1)).toMatchObject({ id: ref.id, status: 'needs_you' });
  });

  it('allows the held request when the answer approves', async () => {
    ask(5);
    expect(await fixture.driver.send(ref, answered('1 (approve)'))).toEqual({
      ok: true,
      value: { delivered: true },
    });
    expect(peer.respond).toHaveBeenCalledWith(5, allowed);
    const resumed = await fixture.driver.status(ref);
    expect(resumed).toMatchObject({ value: { status: 'running' } });
    expect(resumed.ok && resumed.value.turnQuestion).toBeFalsy();
    expect(fixture.written.at(-1)).toMatchObject({ id: ref.id, status: 'running' });
    expect(peer.created).toHaveBeenCalledOnce();
  });

  it('allows the held request on an approval relayed by neo.todo.continue', async () => {
    ask(5);
    await fixture.driver.send(ref, 'Worker delivery: 0c7d\napprove');
    expect(peer.respond).toHaveBeenCalledWith(5, allowed);
  });

  it('allows the held request on an approval that carries Neo reply instructions', async () => {
    ask(5);
    await fixture.driver.send(
      ref,
      withReplyLine(
        'Worker delivery: 0c7d\napprove',
        'session:neo%3Aroot',
        'cli',
        'cursor-cli:cursor-1'
      )
    );
    expect(peer.respond).toHaveBeenCalledWith(5, allowed);
  });

  it.each(['1 (Allow)', '1 (Yes)', '1 (Approved)', '1 (Allow once)'])(
    'allows the held request when the card answer is %s',
    async (choice) => {
      ask(5);
      await fixture.driver.send(ref, answered(choice));
      expect(peer.respond).toHaveBeenCalledWith(5, allowed);
    }
  );

  it('keeps the request held when a scheduled wake arrives', async () => {
    ask(5);
    expect(
      await fixture.driver.send(
        ref,
        '<daemon-note kind="scheduled_wake">\nCheck CI\n</daemon-note>'
      )
    ).toMatchObject({ ok: false, reason: 'busy', notSent: true });
    expect(peer.respond).not.toHaveBeenCalled();
    expect(await fixture.driver.status(ref)).toMatchObject({ value: { status: 'needs_you' } });
  });

  it('keeps the request held when an unrelated message arrives', async () => {
    ask(5);
    expect(
      await fixture.driver.send(ref, 'Worker delivery: 0c7d\nPR #5 is failing CI; fix it.')
    ).toMatchObject({ ok: false, reason: 'busy', notSent: true });
    expect(peer.respond).not.toHaveBeenCalled();
  });

  it('refuses to steer while a request is held', async () => {
    ask(5);
    expect(await fixture.driver.steer(ref, 'Also do X')).toMatchObject({
      ok: false,
      reason: 'busy',
    });
    expect(peer.request).not.toHaveBeenCalledWith(
      'session/prompt',
      expect.objectContaining({ prompt: [{ type: 'text', text: 'Also do X' }] }),
      expect.anything()
    );
  });

  it('cancels the held request on any other answer', async () => {
    ask(5);
    await fixture.driver.send(ref, answered('2 (deny)'));
    expect(peer.respond).toHaveBeenCalledWith(5, cancelled);
  });

  it('cancels a held request when the turn is stopped', async () => {
    ask(5);
    void fixture.driver.stop(ref);
    await vi.waitFor(() => expect(peer.respond).toHaveBeenCalledWith(5, cancelled));
  });
});
