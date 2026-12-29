import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityStart } from '../../../../src/lib/drivers/antigravity-start.ts';
import { createCursorStart } from '../../../../src/lib/drivers/cursor-start.ts';

type Frame = { method: string; params?: unknown; id?: number };
type Handlers = { onNotification: (frame: Frame) => void; onRequest: (frame: Frame) => void };
type Prompt = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  frame: () => void;
};

const peer = vi.hoisted(() => ({
  created: vi.fn(),
  request: vi.fn(),
  respond: vi.fn(),
  respondError: vi.fn(),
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
    sendErrorResponse = peer.respondError;
    sendNotification = peer.notify;
    close = peer.close;
  },
}));

const drivers = [
  {
    adapter: 'antigravity-cli',
    name: 'Antigravity',
    cli: 'Antigravity CLI',
    steering: 'An Antigravity steering request is already active.',
    signIn: 'Sign in to Antigravity CLI before starting a session.',
    init: {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
    },
    initWithoutResume: {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {} } },
    },
    protocol: 'Antigravity must support ACP version 1 session close.',
    noResume: 'This Antigravity CLI does not support ACP resume.',
    resumeMethod: 'session/resume',
    resumeWord: 'resume',
    startTimeoutMs: 15_000,
    check: 'Check the CLI session before retrying.',
    lateText: 'before',
    failedReply: 'before',
    stopWhileClosing: true,
    create: (folder: string, write: (fact: unknown) => void, readTurns?: unknown) =>
      createAntigravityStart(
        'agy',
        'fixture',
        'antigravity-cli',
        async (id) => (id.startsWith('own') ? folder : undefined),
        readTurns as never,
        write
      ),
  },
  {
    adapter: 'cursor-cli',
    name: 'Cursor CLI',
    cli: 'Cursor CLI',
    steering: 'A Cursor CLI steering request is already active.',
    signIn: 'Sign in to Cursor CLI with cursor-agent login before starting a session.',
    init: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    initWithoutResume: { protocolVersion: 1, agentCapabilities: {} },
    protocol: 'Cursor CLI must support ACP version 1.',
    noResume: 'This Cursor CLI does not support ACP session loading.',
    resumeMethod: 'session/load',
    resumeWord: 'load',
    startTimeoutMs: 30_000,
    check: 'Check the session before retrying.',
    lateText: 'before after',
    failedReply: undefined,
    stopWhileClosing: false,
    create: (folder: string, write: (fact: unknown) => void) =>
      createCursorStart(
        'cursor-agent',
        'fixture',
        'cursor-cli',
        async (id) => (id.startsWith('own') ? folder : undefined),
        write,
        (id) => id === 'own-archived'
      ),
  },
];

describe.each(drivers)('$name turns over ACP', (kind) => {
  const ref = { adapter: kind.adapter, id: 'own-1' };
  const shuttingDown = `The ${kind.name} driver is shutting down.`;
  let folder: string;
  let written: unknown[];
  let prompts: Prompt[];
  let replies: Record<string, (params: { sessionId?: string }) => unknown>;
  let driver: ReturnType<(typeof kind)['create']>;

  const start = (place: { folder?: string } = { folder }) =>
    driver.start({
      place: { machine: 'fixture', name: 'Workspace', ...place },
      title: 'Run',
      message: 'Hello',
    });
  const emit = (text: string) =>
    (peer.created.mock.lastCall![0] as Handlers).onNotification({
      method: 'session/update',
      params: {
        sessionId: ref.id,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      },
    });
  const end = (index: number, stopReason: string) => {
    prompts[index]!.frame();
    prompts[index]!.resolve({ result: { stopReason } });
  };
  const settled = async (receipt?: { executionId: string; inputId: string }) => {
    await vi.waitFor(async () =>
      expect(await driver.status(ref, undefined, receipt)).not.toMatchObject({
        value: { status: 'running' },
      })
    );
    const status = await driver.status(ref, undefined, receipt);
    if (!status.ok) throw new Error(status.detail);
    return status.value;
  };

  beforeEach(() => {
    vi.resetAllMocks();
    folder = mkdtempSync(join(tmpdir(), 'acp-turns-test-'));
    written = [];
    prompts = [];
    replies = {
      initialize: () => ({ result: kind.init }),
      'session/new': () => ({ result: { sessionId: ref.id } }),
      [kind.resumeMethod]: () => ({ result: {} }),
      'session/close': () => ({ result: {} }),
    };
    peer.request.mockImplementation(
      (
        method: string,
        params: { sessionId?: string },
        options?: { onResponseFrame: () => void }
      ) =>
        method === 'session/prompt'
          ? new Promise((resolve, reject) =>
              prompts.push({ resolve, reject, frame: () => options!.onResponseFrame() })
            )
          : Promise.resolve().then(() => replies[method]!(params))
    );
    driver = kind.create(folder, (fact) => written.push(fact));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await driver.close();
    rmSync(folder, { recursive: true, force: true });
  });

  it.each([
    ['initialize', () => ({ error: { code: -32000 } }), 'unreachable', kind.signIn],
    ['initialize', () => ({ result: { protocolVersion: 2 } }), 'unreachable', kind.protocol],
    ['session/new', () => ({ error: { code: -32000 } }), 'unreachable', kind.signIn],
    [
      'session/new',
      () => ({ error: { code: -1 } }),
      'unreachable',
      `${kind.name} rejected session creation (-1).`,
    ],
    [
      'session/new',
      () => ({ result: {} }),
      'not_delivered',
      `${kind.name} did not confirm the session.`,
    ],
    ['session/new', () => Promise.reject(new Error('pipe closed')), 'unreachable', 'pipe closed'],
    ['session/new', () => Promise.reject('gone'), 'unreachable', `${kind.name} could not start.`],
  ])('refuses a start when %s fails', async (method, reply, reason, detail) => {
    replies[method] = reply;
    expect(await start()).toEqual({ ok: false, reason, detail, notSent: true });
    expect(peer.close).toHaveBeenCalledOnce();
    expect(prompts).toHaveLength(0);
  });

  it('gives up when the session does not open in time', async () => {
    vi.useFakeTimers();
    const opening = Promise.withResolvers<void>();
    replies['session/new'] = () => {
      opening.resolve();
      return new Promise(() => {});
    };
    const starting = start();
    await opening.promise;
    await vi.advanceTimersByTimeAsync(kind.startTimeoutMs - 1);
    expect(peer.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await starting).toMatchObject({
      reason: 'unreachable',
      detail: `${kind.name} session creation timed out.`,
    });
  });

  it('refuses a workspace it cannot use', async () => {
    const file = join(folder, 'file');
    writeFileSync(file, '');
    expect(await start({})).toEqual({
      ok: false,
      reason: 'invalid_place',
      detail: `${kind.name} needs a local workspace.`,
      notSent: true,
    });
    expect(await start({ folder: file })).toEqual({
      ok: false,
      reason: 'invalid_place',
      detail: `${kind.name} needs an absolute workspace directory.`,
      notSent: true,
    });
    expect(peer.created).not.toHaveBeenCalled();
  });

  it('refuses a session id it already holds', async () => {
    await start();
    expect(await start()).toEqual({
      ok: false,
      reason: 'not_delivered',
      detail: `${kind.name} could not establish a new owned session.`,
      notSent: true,
    });
    expect(peer.close).toHaveBeenCalledOnce();
    expect(prompts).toHaveLength(1);
  });

  it('refuses requests it does not know and ignores other notifications', async () => {
    await start();
    const handlers = peer.created.mock.lastCall![0] as Handlers;
    handlers.onRequest({ id: 9, method: 'fs/read_text_file' });
    expect(peer.respondError).toHaveBeenCalledWith(9, {
      code: -32601,
      message: 'Method not supported',
    });
    handlers.onNotification({ method: 'session/other', params: {} });
    end(0, 'end_turn');
    expect((await settled()).lastReply).toBeUndefined();
  });

  it('refuses everything once it is closing', async () => {
    await start();
    void driver.close();
    const refused = { ok: false, reason: 'unreachable', detail: shuttingDown, notSent: true };
    expect(await driver.steer(ref, 'Hi')).toEqual(refused);
    expect(await start()).toEqual(refused);
    expect(await driver.send({ ...ref, id: 'own-2' }, 'Hi')).toEqual(refused);
  });

  it('closes a session that opened while it was closing', async () => {
    let open!: (value: unknown) => void;
    replies['session/new'] = () => new Promise((resolve) => (open = resolve));
    const starting = start();
    await vi.waitFor(() => expect(open).toBeDefined());
    void driver.close();
    open({ result: { sessionId: ref.id } });
    expect(await starting).toMatchObject({ ok: false, reason: 'not_delivered' });

    driver = kind.create(folder, () => {});
    let resume!: (value: unknown) => void;
    replies[kind.resumeMethod] = () => new Promise((resolve) => (resume = resolve));
    const sending = driver.send(ref, 'Hi');
    await vi.waitFor(() => expect(resume).toBeDefined());
    void driver.close();
    resume({ result: {} });
    expect(await sending).toMatchObject({ reason: 'unreachable', detail: shuttingDown });
    expect(prompts).toHaveLength(0);
  });

  it('sends to a session it owns', async () => {
    const sent = await driver.send(ref, 'Again');
    const receipt = { executionId: ref.id, inputId: expect.any(String) };
    expect(sent).toEqual({ ok: true, value: { delivered: false, unconfirmed: true, receipt } });
    expect(await driver.status(ref)).toMatchObject({
      value: {
        title: `${kind.cli} session`,
        place: { machine: 'fixture', folder },
        inputEvidence: { state: 'pending' },
        watchHint: `Open this session in ${kind.cli}. HyperNeo shows the most recent owned turn.`,
      },
    });
    expect(await driver.send(ref, 'More')).toEqual({
      ok: false,
      reason: 'busy',
      detail: `${kind.name} is already working in this session.`,
      notSent: true,
    });
    emit('Done.');
    end(0, 'end_turn');
    const work = await settled(sent.ok ? sent.value.receipt : undefined);
    expect(work).toMatchObject({
      status: 'done',
      lastReply: 'Done.',
      inputEvidence: {
        receipt,
        state: 'observed',
        transcriptState: 'completed',
        exchange: [
          { role: 'user', text: 'Again' },
          { role: 'agent', text: 'Done.' },
        ],
        exchangeCut: false,
        replyAt: expect.any(Number),
      },
      turnEnds: [{ message: 'Done.' }],
    });
    const other = { executionId: ref.id, inputId: 'other' };
    expect((await settled(other)).inputEvidence).toEqual({ receipt: other, state: 'unavailable' });
  });

  it('refuses a send it cannot make', async () => {
    expect(await driver.send({ ...ref, id: 'theirs' }, 'Hi')).toMatchObject({
      reason: 'not_started_by_us',
      notSent: true,
    });
    expect(await driver.send({ ...ref, adapter: 'other' }, 'Hi')).toMatchObject({
      reason: 'not_started_by_us',
    });
    replies[kind.resumeMethod] = () => ({ error: { code: -1 } });
    expect(await driver.send(ref, 'Hi')).toMatchObject({
      reason: 'unreachable',
      detail: `${kind.name} rejected session ${kind.resumeWord} (-1).`,
    });
    replies.initialize = () => ({ result: kind.initWithoutResume });
    expect(await driver.send(ref, 'Hi')).toEqual({
      ok: false,
      reason: 'not_supported',
      detail: kind.noResume,
      notSent: true,
    });
  });

  it.each([
    ['cancelled', 'stopped', 'before'],
    ['refusal', 'failed', `${kind.name} did not complete the turn. ${kind.check}`],
  ])('records a turn that ends with %s', async (stopReason, status, message) => {
    const sent = await driver.send(ref, 'Again');
    emit('before');
    end(0, stopReason);
    const work = await settled(sent.ok ? sent.value.receipt : undefined);
    expect(work).toMatchObject({
      status,
      turnEnds: [{ message }],
      inputEvidence: { state: 'unavailable' },
    });
    expect(work.lastReply).toBe(status === 'failed' ? kind.failedReply : 'before');
    expect(written.at(-1)).toMatchObject({ id: ref.id, status });
    expect(await driver.stop(ref)).toEqual({ ok: true, value: { stopped: false } });
  });

  it('records a lost connection', async () => {
    await start();
    prompts[0]!.reject(new Error('gone'));
    expect(await settled()).toMatchObject({
      status: 'failed',
      turnEnds: [{ message: `${kind.name} disconnected during the turn. ${kind.check}` }],
    });
  });

  it('cuts a long reply', async () => {
    const sent = await driver.send(ref, 'Again');
    emit('a'.repeat(15_999));
    emit('bcd');
    end(0, 'end_turn');
    const work = await settled(sent.ok ? sent.value.receipt : undefined);
    expect(work.lastReply).toBe(`${'a'.repeat(15_999)}b`);
    expect(work.inputEvidence).toMatchObject({ exchangeCut: true });
  });

  it('treats text after the response in its own way', async () => {
    await start();
    emit('before');
    prompts[0]!.frame();
    emit(' after');
    prompts[0]!.resolve({ result: { stopReason: 'end_turn' } });
    expect((await settled()).lastReply).toBe(kind.lateText);
  });

  it('stops once, and says so when the peer does not confirm', async () => {
    vi.useFakeTimers();
    await start();
    const first = driver.stop(ref);
    const second = driver.stop(ref);
    await vi.advanceTimersByTimeAsync(10_000);
    const detail = `${kind.name} did not confirm cancellation. Check work.status before retrying.`;
    expect(await first).toEqual({ ok: false, reason: 'unreachable', detail });
    expect(await second).toEqual({ ok: false, reason: 'unreachable', detail });
    expect(peer.notify).toHaveBeenCalledOnce();
    expect(await driver.steer(ref, 'Hi')).toEqual({
      ok: false,
      reason: 'not_open',
      detail: `There is no active ${kind.name} prompt to steer.`,
      notSent: true,
    });
  });

  it('answers a stop that arrives while the finished turn is closing', async () => {
    let closed!: () => void;
    peer.close.mockImplementationOnce(() => new Promise<void>((resolve) => (closed = resolve)));
    await start();
    end(0, 'cancelled');
    await vi.waitFor(() => expect(peer.close).toHaveBeenCalledOnce());
    expect(await driver.stop(ref)).toEqual({ ok: true, value: { stopped: kind.stopWhileClosing } });
    expect(await driver.steer(ref, 'Hi')).toMatchObject({ reason: 'not_open' });
    expect(await driver.send(ref, 'Hi')).toMatchObject({ reason: 'busy' });
    closed();
    expect(await settled()).toMatchObject({ status: 'stopped' });
  });

  it('allows one steering message at a time', async () => {
    await start();
    expect(await driver.steer(ref, 'First')).toMatchObject({
      ok: true,
      value: { unconfirmed: true, receipt: { executionId: ref.id } },
    });
    expect(await driver.steer(ref, 'Second')).toEqual({
      ok: false,
      reason: 'busy',
      detail: kind.steering,
      notSent: true,
    });
  });

  it('knows nothing about sessions it does not hold', async () => {
    const unknown = { ...ref, id: 'own-9' };
    expect(await driver.status(unknown)).toEqual({
      ok: false,
      reason: 'not_found',
      detail: `This daemon has no retained ${kind.name} turn for that session.`,
      notSent: true,
    });
    expect(await driver.stop(unknown)).toEqual({
      ok: false,
      reason: 'not_found',
      detail: `This daemon has no owned ${kind.name} turn for that session.`,
      notSent: true,
    });
  });

  it('keeps the last hundred finished turns', async () => {
    for (let index = 1; index <= 101; index++) {
      replies['session/new'] = () => ({ result: { sessionId: `own-${index}` } });
      await start();
      end(index - 1, 'end_turn');
      const current = { ...ref, id: `own-${index}` };
      await vi.waitFor(
        async () =>
          expect(await driver.status(current)).toMatchObject({ value: { status: 'done' } }),
        { interval: 1 }
      );
    }
    expect(await driver.status(ref)).toMatchObject({ reason: 'not_found' });
    expect(await driver.status({ ...ref, id: 'own-2' })).toMatchObject({ ok: true });
  });
});

describe('createAntigravityStart saved history', () => {
  const [antigravity] = drivers;
  const ref = { adapter: 'antigravity-cli', id: 'own-1' };
  const turn = (text: string, reply: string, textComplete = true) => ({
    turns: [
      { role: 'user', text },
      { role: 'assistant', text: reply, textComplete },
    ],
  });

  const steerTo = async (
    message: string,
    readTurns?: unknown,
    closeReply: unknown = { result: {} }
  ) => {
    vi.resetAllMocks();
    const folder = mkdtempSync(join(tmpdir(), 'acp-turns-test-'));
    const prompts: ((value: unknown) => void)[] = [];
    peer.request.mockImplementation((method: string) => {
      if (method === 'session/prompt') return new Promise((resolve) => prompts.push(resolve));
      if (method === 'initialize') return Promise.resolve({ result: antigravity!.init });
      if (method === 'session/close') return Promise.resolve(closeReply);
      return Promise.resolve({ result: { sessionId: ref.id } });
    });
    const driver = antigravity!.create(folder, () => {}, readTurns);
    try {
      await driver.start({
        place: { machine: 'fixture', folder, name: 'W' },
        title: 'Run',
        message: 'First',
      });
      const sent = await driver.steer(ref, message);
      prompts[0]!({ result: { stopReason: 'cancelled' } });
      prompts[1]!({ result: { stopReason: 'end_turn' } });
      const receipt = sent.ok ? sent.value.receipt : undefined;
      await vi.waitFor(async () =>
        expect(await driver.status(ref, undefined, receipt)).not.toMatchObject({
          value: { status: 'running' },
        })
      );
      return await driver.status(ref, undefined, receipt);
    } finally {
      await driver.close();
      rmSync(folder, { recursive: true, force: true });
    }
  };

  it('reads the steered reply from the saved session', async () => {
    const status = await steerTo('Second', async () => turn('Second', 'Saved reply', false));
    expect(status).toMatchObject({
      value: {
        status: 'done',
        lastReply: 'Saved reply',
        turnEnds: [{ message: 'Saved reply' }],
        inputEvidence: { state: 'observed', exchangeCut: true },
      },
    });
  });

  it.each([
    ['another turn was saved', 'Second', async () => turn('Other', 'Wrong')],
    ['reading fails', 'Second', async () => Promise.reject(new Error('locked'))],
    ['there is no reader', 'Second', undefined],
    ['the message repeats the interrupted one', 'First', async () => turn('First', 'Old')],
  ])('does not guess the steered reply when %s', async (_case, message, readTurns) => {
    const status = await steerTo(message, readTurns);
    expect(status).toMatchObject({
      value: {
        status: 'done',
        turnEnds: [{ message: 'The saved steering reply is unavailable.' }],
        inputEvidence: { state: 'unavailable' },
      },
    });
    expect(status.ok && status.value.lastReply).toBeUndefined();
  });

  it('fails the turn when the session was not saved', async () => {
    expect(await steerTo('Second', undefined, { error: { code: -1 } })).toMatchObject({
      value: {
        status: 'failed',
        turnEnds: [
          {
            message:
              'Antigravity did not confirm saved history. Check the CLI session before retrying.',
          },
        ],
      },
    });
  });
});

it('does not send to an archived Cursor session', async () => {
  vi.resetAllMocks();
  const driver = drivers[1]!.create(tmpdir(), () => {});
  expect(await driver.send({ adapter: 'cursor-cli', id: 'own-archived' }, 'Hi')).toEqual({
    ok: false,
    reason: 'not_open',
    detail: 'Restore this Cursor CLI session first.',
    notSent: true,
  });
  expect(peer.created).not.toHaveBeenCalled();
});
