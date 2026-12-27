import { describe, expect, mock, test } from 'bun:test';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import { type OxapHubClient, OxapHubRequestError } from '../../../../src/lib/oxap/oxap-hub-client';
import type { OxapQueryHub } from '../../../../src/lib/oxap/oxap-query';
import * as queryModule from '../../../../src/lib/oxap/oxap-query';

const createOxapQueryHub = (
  queryModule as unknown as {
    createOxapQueryHub(
      client: OxapHubClient,
      model?: { adapter: string; id: () => string | undefined }
    ): OxapQueryHub;
  }
).createOxapQueryHub;
type Listener = Parameters<OxapHubClient['subscribe']>[1];

const prompt = {
  type: 'user',
  session_id: 'synthetic-session',
  parent_tool_use_id: null,
  message: { role: 'user', content: 'synthetic prompt' },
} as SDKUserMessage;

function fixture(
  mode: 'text' | 'open' | 'failed-stream' | 'refused-submit' | 'session-state' = 'text',
  announce?: string
) {
  const operations: string[] = [];
  let listener!: Listener;
  const unsubscribe = mock(async () => {});
  const subscribe = mock(async (sessionId: string, received: Listener) => {
    operations.push(`events:${sessionId}`);
    listener = received;
    return { id: 3, unsubscribe };
  });
  const request = mock(
    async (op: string, _parameters: Record<string, unknown>): Promise<unknown> => {
      operations.push(op);
      if (op === 'submit') {
        if (mode === 'refused-submit') throw new Error('synthetic submit refusal');
        if (announce)
          listener({ kind: 'event', id: 3, event: announce, data: { id: 3, event: announce } });
        if (mode === 'failed-stream') {
          listener({
            kind: 'event',
            id: 3,
            event: 'oap-stream-failed',
            data: { id: 3, event: 'oap-stream-failed', run_id: 'run-1' },
          });
        } else {
          for (const envelope of [
            ...(mode === 'session-state'
              ? [
                  {
                    type: 'session.state.updated',
                    session_id: 'synthetic-session',
                    payload: { status: 'running' },
                  },
                ]
              : []),
            {
              type: 'content.delta',
              id: 'delta-1',
              run_id: 'run-1',
              payload: { part: { type: 'text', text: 'synthetic reply' } },
            },
            { type: 'run.completed', id: 'end-1', run_id: 'run-1', payload: {} },
          ]) {
            if (mode === 'open' && envelope.type === 'run.completed') break;
            listener({
              kind: 'event',
              id: 3,
              event: 'envelope',
              data: { id: 3, event: 'envelope', envelope },
            });
          }
        }
        return {
          type: 'session.message.submit.response',
          payload: { accepted: true, session_id: 'synthetic-session', run_id: 'run-1' },
        };
      }
      return {
        type: 'run.cancel.response',
        payload: { accepted: true, session_id: 'synthetic-session', run_id: 'run-1' },
      };
    }
  );
  const client = { subscribe, request } as unknown as OxapHubClient;
  return { client, subscribe, request, unsubscribe, operations };
}

function releaseHub(hub: OxapQueryHub): void {
  (hub as unknown as { release(): void }).release();
}

describe('OAP query hub transport', () => {
  test.each(['queued', 'running', 'invalid', 'probe-timeout'])(
    'a timed-out submit checks hub status %s before allowing another submit',
    async (status) => {
      const host = fixture();
      const timeout = new OxapHubRequestError('timeout', 'submit timed out');
      const send = host.request.getMockImplementation()!;
      let submitted = false;
      host.request.mockImplementation(async (op, parameters) => {
        if (op === 'work.status') {
          host.operations.push(op);
          if (status === 'probe-timeout')
            throw new OxapHubRequestError('timeout', 'status timed out');
          return { ref: { session_id: 'synthetic-session' }, status, run_id: 'run-1' };
        }
        if (op === 'submit' && !submitted) {
          submitted = true;
          host.operations.push(op);
          throw timeout;
        }
        return send(op, parameters);
      });
      const hub = createOxapQueryHub(host.client);
      await expect(hub.submit('synthetic-session', prompt)).rejects.toBe(timeout);
      host.operations.length = 0;
      await expect(hub.submit('synthetic-session', prompt)).rejects.toMatchObject({
        code: 'run_active',
      });
      expect(host.operations).toEqual(['work.status']);
      expect(host.request.mock.calls.filter(([op]) => op === 'submit')).toHaveLength(1);
    }
  );

  test.each([{}, { held: false, status: 'running', run_id: 'old-run' }])(
    'a successful idle or unheld status probe permits a new prompt after timeout',
    async (work) => {
      const host = fixture();
      const timeout = new OxapHubRequestError('timeout', 'submit timed out');
      host.request.mockRejectedValueOnce(timeout);
      const hub = createOxapQueryHub(host.client);
      await expect(hub.submit('synthetic-session', prompt)).rejects.toBe(timeout);
      host.request.mockResolvedValueOnce({ ref: { session_id: 'synthetic-session' }, ...work });
      await expect(
        hub.submit('synthetic-session', { ...prompt, uuid: 'new-prompt' })
      ).resolves.toEqual({ runId: 'run-1' });
      expect(host.request.mock.calls.map(([op]) => op)).toEqual([
        'submit',
        'work.status',
        'submit',
      ]);
      releaseHub(hub);
    }
  );

  test('reconciles a parked unsupported interaction by cancelling its run and checking again', async () => {
    const host = fixture();
    const timeout = new OxapHubRequestError('timeout', 'submit timed out');
    host.request.mockRejectedValueOnce(timeout);
    const hub = createOxapQueryHub(host.client);
    await expect(hub.submit('synthetic-session', prompt)).rejects.toBe(timeout);
    host.request
      .mockResolvedValueOnce({
        ref: { session_id: 'synthetic-session' },
        status: 'needs_you',
        run_id: 'parked-run',
      })
      .mockResolvedValueOnce({
        type: 'run.cancel.response',
        payload: { accepted: true, session_id: 'synthetic-session', run_id: 'parked-run' },
      })
      .mockResolvedValueOnce({ ref: { session_id: 'synthetic-session' }, status: 'stopped' });
    await expect(
      hub.submit('synthetic-session', { ...prompt, uuid: 'new-prompt' })
    ).resolves.toEqual({ runId: 'run-1' });
    expect(host.request.mock.calls.map(([op]) => op)).toEqual([
      'submit',
      'work.status',
      'cancel',
      'work.status',
      'submit',
    ]);
    expect(host.request.mock.calls[2][1]).toMatchObject({
      request: { payload: { run_id: 'parked-run' } },
    });
    releaseHub(hub);
  });

  test('a failed status probe can recover on a later successful probe', async () => {
    const host = fixture();
    host.request.mockRejectedValueOnce(new OxapHubRequestError('timeout', 'submit timed out'));
    const hub = createOxapQueryHub(host.client);
    await expect(hub.submit('synthetic-session', prompt)).rejects.toThrow('submit timed out');
    host.request.mockRejectedValueOnce(new Error('status unavailable'));
    await expect(hub.submit('synthetic-session', prompt)).rejects.toMatchObject({
      code: 'run_active',
    });
    host.request.mockResolvedValueOnce({ ref: { session_id: 'synthetic-session' } });
    await expect(
      hub.submit('synthetic-session', { ...prompt, uuid: 'new-prompt' })
    ).resolves.toEqual({ runId: 'run-1' });
    expect(host.request.mock.calls.map(([op]) => op)).toEqual([
      'submit',
      'work.status',
      'work.status',
      'submit',
    ]);
    releaseHub(hub);
  });

  test('a retired reconciliation cannot cancel work after its successor starts', async () => {
    const host = fixture();
    host.request.mockRejectedValueOnce(new OxapHubRequestError('timeout', 'submit timed out'));
    const hub = createOxapQueryHub(host.client);
    await expect(hub.submit('synthetic-session', prompt)).rejects.toThrow('submit timed out');
    let finishProbe!: (value: unknown) => void;
    host.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishProbe = resolve;
        })
    );
    const old = hub.submit('synthetic-session', prompt).catch((error: Error) => error);
    releaseHub(hub);
    host.request.mockResolvedValueOnce({
      ref: { session_id: 'synthetic-session' },
      status: 'done',
    });
    await hub.submit('synthetic-session', { ...prompt, uuid: 'successor' });
    finishProbe({
      ref: { session_id: 'synthetic-session' },
      status: 'needs_you',
      run_id: 'parked-run',
    });
    expect(((await old) as Error).message).toContain('closed');
    expect(host.request.mock.calls.filter(([op]) => op === 'cancel')).toHaveLength(0);
    releaseHub(hub);
  });

  test.each(['done', 'failed', 'stopped'])(
    'a new prompt can submit after a timeout when hub work is %s',
    async (status) => {
      const host = fixture();
      const timeout = new OxapHubRequestError('timeout', 'submit timed out');
      host.request.mockRejectedValueOnce(timeout);
      const hub = createOxapQueryHub(host.client);
      await expect(hub.submit('synthetic-session', prompt)).rejects.toBe(timeout);
      host.request.mockResolvedValueOnce({ ref: { session_id: 'synthetic-session' }, status });
      await expect(
        hub.submit('synthetic-session', { ...prompt, uuid: 'new-prompt' })
      ).resolves.toEqual({ runId: 'run-1' });
      expect(host.request.mock.calls.map(([op]) => op)).toEqual([
        'submit',
        'work.status',
        'submit',
      ]);
      releaseHub(hub);
    }
  );

  test.each([
    [
      new OxapHubRequestError('timeout', 'submit timed out'),
      new OxapHubRequestError('invalid_request', 'unsubscribe refused'),
    ],
    [
      new OxapHubRequestError('invalid_request', 'submit refused'),
      new OxapHubRequestError('timeout', 'unsubscribe timed out'),
    ],
  ])(
    'preserves the submit outcome when releasing its subscription also fails',
    async (submitError, cleanupError) => {
      const host = fixture();
      host.request.mockRejectedValueOnce(submitError);
      host.unsubscribe.mockRejectedValueOnce(cleanupError);
      await expect(
        createOxapQueryHub(host.client).submit('synthetic-session', prompt)
      ).rejects.toBe(submitError);
      expect(host.unsubscribe).toHaveBeenCalledTimes(1);
    }
  );

  test('rejects submit acceptance for another session', async () => {
    const host = fixture();
    host.request.mockImplementationOnce(async () => ({
      type: 'session.message.submit.response',
      payload: { accepted: true, session_id: 'other-session', run_id: 'run-1' },
    }));
    const hub = createOxapQueryHub(host.client);
    await expect(hub.submit('synthetic-session', prompt)).rejects.toThrow(/accept|scope/i);
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test('drops events scoped to a different session even when the run id matches', async () => {
    let listener!: Listener;
    const subscribe = mock(async (_sessionId: string, receive: Listener) => {
      listener = receive;
      return { id: 1, unsubscribe: async () => {} };
    });
    const request = mock(async () => {
      for (const [sessionId, id] of [
        ['other-session', 'foreign'],
        ['synthetic-session', 'own'],
      ]) {
        listener({
          kind: 'event',
          id: 1,
          event: 'envelope',
          data: {
            id: 1,
            event: 'envelope',
            envelope: {
              type: 'run.completed',
              session_id: sessionId,
              run_id: 'run-1',
              id,
              payload: {},
            },
          },
        });
      }
      return {
        type: 'session.message.submit.response',
        payload: { accepted: true, session_id: 'synthetic-session', run_id: 'run-1' },
      };
    });
    const hub = createOxapQueryHub({ subscribe, request } as unknown as OxapHubClient);
    const { runId } = await hub.submit('synthetic-session', prompt);
    const received: unknown[] = [];
    for await (const event of hub.events(
      'synthetic-session',
      runId,
      new AbortController().signal
    )) {
      received.push(event.id);
      break;
    }
    expect(received).toEqual(['own']);
  });

  test('subscribes before submitting so immediate text and terminal events are not lost', async () => {
    const host = fixture();
    const hub = createOxapQueryHub(host.client);
    const { runId } = await hub.submit('synthetic-session', prompt);
    const received: unknown[] = [];
    for await (const event of hub.events(
      'synthetic-session',
      runId,
      new AbortController().signal
    )) {
      received.push(event);
      if (event.type === 'run.completed') break;
    }
    expect(host.operations).toEqual(['events:synthetic-session', 'submit']);
    expect(host.request).toHaveBeenCalledTimes(1);
    expect(host.request).toHaveBeenCalledWith('submit', {
      session_id: 'synthetic-session',
      request: expect.objectContaining({
        protocol: 'oxap',
        version: '0.2',
        profile: 'oxap.agent-control-core',
        type: 'session.message.submit.request',
        session_id: 'synthetic-session',
        payload: {
          session_id: 'synthetic-session',
          delivery: 'auto',
          messages: [{ role: 'user', content: 'synthetic prompt' }],
        },
      }),
    });
    expect(received.map((event) => (event as { type: string }).type)).toEqual([
      'content.delta',
      'run.completed',
    ]);
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test('keeps a session hub usable after a completed query is closed', async () => {
    const host = fixture();
    const hub = createOxapQueryHub(host.client);
    for (let turn = 0; turn < 2; turn++) {
      const query = queryModule.createOxapQuery({
        sessionId: 'synthetic-session',
        prompt: (async function* () {
          yield prompt;
        })(),
        hub,
      });
      const messages: string[] = [];
      for await (const message of query) messages.push(message.type);
      query.close();
      expect(messages).toEqual(['stream_event', 'assistant', 'result']);
    }
    expect(host.operations.filter((op) => op === 'submit')).toHaveLength(2);
    expect(host.unsubscribe).toHaveBeenCalledTimes(2);
  });

  test('a retired attempt cannot release its successor subscription', async () => {
    const host = fixture();
    const hub = createOxapQueryHub(host.client) as unknown as {
      submit(sessionId: string, message: SDKUserMessage, owner: symbol): Promise<{ runId: string }>;
      release(owner: symbol): void;
      events: OxapQueryHub['events'];
    };
    const oldOwner = Symbol('old');
    const currentOwner = Symbol('current');
    const first = await hub.submit('synthetic-session', prompt, oldOwner);
    for await (const event of hub.events(
      'synthetic-session',
      first.runId,
      new AbortController().signal
    )) {
      if (event.type === 'run.completed') break;
    }
    const second = await hub.submit('synthetic-session', prompt, currentOwner);
    hub.release(oldOwner);
    const received: string[] = [];
    for await (const event of hub.events(
      'synthetic-session',
      second.runId,
      new AbortController().signal
    )) {
      received.push(event.type);
      if (event.type === 'run.completed') break;
    }
    expect(received).toEqual(['content.delta', 'run.completed']);
    expect(host.unsubscribe).toHaveBeenCalledTimes(2);
  });

  test('delivers a synchronous burst of 512 events and its terminal without dropping any', async () => {
    let receive!: Listener;
    const unsubscribe = mock(async () => {});
    const subscribe = mock(async (_session: string, listener: Listener) => {
      receive = listener;
      return { id: 3, unsubscribe };
    });
    const request = mock(async () => {
      for (let index = 0; index < 512; index++) {
        const envelope = {
          type: 'content.delta',
          id: `delta-${index}`,
          run_id: 'run-1',
          payload: { part: { type: 'text', text: String(index) } },
        };
        receive({
          kind: 'event',
          id: 3,
          event: 'envelope',
          data: { id: 3, event: 'envelope', envelope },
        });
      }
      const envelope = { type: 'run.completed', id: 'terminal', run_id: 'run-1', payload: {} };
      receive({
        kind: 'event',
        id: 3,
        event: 'envelope',
        data: { id: 3, event: 'envelope', envelope },
      });
      return {
        type: 'session.message.submit.response',
        payload: { accepted: true, session_id: 'synthetic-session', run_id: 'run-1' },
      };
    });
    const hub = createOxapQueryHub({ subscribe, request } as unknown as OxapHubClient);
    const { runId } = await hub.submit('synthetic-session', prompt);
    const ids: unknown[] = [];
    for await (const event of hub.events(
      'synthetic-session',
      runId,
      new AbortController().signal
    )) {
      ids.push(event.id);
      if (event.type === 'run.completed') break;
    }
    expect(ids).toEqual([
      ...Array.from({ length: 512 }, (_, index) => `delta-${index}`),
      'terminal',
    ]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  test('releasing a pending subscription lets a successor start without submitting the old one', async () => {
    let finishFirst!: (subscription: { id: number; unsubscribe(): Promise<void> }) => void;
    const firstSubscription = new Promise<{ id: number; unsubscribe(): Promise<void> }>(
      (resolve) => {
        finishFirst = resolve;
      }
    );
    const oldUnsubscribe = mock(async () => {});
    const newUnsubscribe = mock(async () => {});
    const subscribe = mock()
      .mockImplementationOnce(() => firstSubscription)
      .mockImplementationOnce(async () => ({ id: 4, unsubscribe: newUnsubscribe }));
    const request = mock(async () => ({
      type: 'session.message.submit.response',
      payload: { accepted: true, session_id: 'synthetic-session', run_id: 'run-2' },
    }));
    const hub = createOxapQueryHub({ subscribe, request } as unknown as OxapHubClient);
    const old = hub.submit('synthetic-session', prompt).catch((error: Error) => error);
    releaseHub(hub);
    const current = await hub.submit('synthetic-session', prompt);
    finishFirst({ id: 3, unsubscribe: oldUnsubscribe });
    expect(await old).toBeInstanceOf(Error);
    expect(current.runId).toBe('run-2');
    expect(request).toHaveBeenCalledTimes(1);
    expect(oldUnsubscribe).toHaveBeenCalledTimes(1);
    releaseHub(hub);
    await Promise.resolve();
    expect(newUnsubscribe).toHaveBeenCalledTimes(1);
  });

  test('joins text blocks into the plain string required by the Codex adapter', async () => {
    const host = fixture();
    const hub = createOxapQueryHub(host.client);
    await hub.submit('synthetic-session', {
      ...prompt,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'first ' },
          { type: 'text', text: 'second' },
        ],
      },
    } as SDKUserMessage);
    expect(host.request).toHaveBeenCalledWith(
      'submit',
      expect.objectContaining({
        request: expect.objectContaining({
          payload: expect.objectContaining({
            messages: [{ role: 'user', content: 'first second' }],
          }),
        }),
      })
    );
    releaseHub(hub);
  });

  test('preserves the chat reply after a session-scoped state update', async () => {
    const host = fixture('session-state');
    const hub = createOxapQueryHub(host.client);
    const { runId } = await hub.submit('synthetic-session', prompt);
    const events = [];
    for await (const event of hub.events(
      'synthetic-session',
      runId,
      new AbortController().signal
    )) {
      events.push(event);
      if (event.type === 'run.completed') break;
    }
    expect(events.map(({ type }) => type)).toEqual(['content.delta', 'run.completed']);
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test('disconnect during cancellation flushes partial text and unsubscribes once', async () => {
    const host = fixture('open');
    const cancellation = Promise.withResolvers<never>();
    const disconnected = new Error('hub disconnected');
    const query = queryModule.createOxapQuery({
      sessionId: 'synthetic-session',
      prompt: (async function* () {
        yield prompt;
      })(),
      hub: createOxapQueryHub(host.client),
    });
    const stream = query[Symbol.asyncIterator]();
    expect((await stream.next()).value).toMatchObject({ type: 'stream_event' });
    host.request.mockImplementationOnce(() => cancellation.promise);
    const interrupted = query.interrupt();
    expect(host.request.mock.calls.map(([op]) => op)).toEqual(['submit', 'cancel']);
    host.subscribe.mock.calls[0][1](disconnected);
    expect((await stream.next()).value).toMatchObject({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'synthetic reply' }] },
    });
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
    await expect(stream.next()).rejects.toBe(disconnected);
    query.close();
    cancellation.reject(disconnected);
    await expect(interrupted).rejects.toBe(disconnected);
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
    expect(host.request).toHaveBeenCalledTimes(2);
  });

  test('reports a stream failure without automatically resubmitting', async () => {
    const host = fixture('failed-stream');
    const hub = createOxapQueryHub(host.client);
    const { runId } = await hub.submit('synthetic-session', prompt);
    const consume = async () => {
      for await (const event of hub.events(
        'synthetic-session',
        runId,
        new AbortController().signal
      ))
        void event;
    };
    await expect(consume()).rejects.toThrow(/stream.failed/i);
    expect(host.operations).toEqual(['events:synthetic-session', 'submit']);
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['oxap-subscribed', ['content.delta', 'run.completed']],
    ['oap-subscribed', 'OAP hub oap-subscribed'],
  ])('reads the 0.2 subscription acknowledgement %s', async (announce, expected) => {
    const host = fixture('text', announce);
    const hub = createOxapQueryHub(host.client);
    const { runId } = await hub.submit('synthetic-session', prompt);
    const received: string[] = [];
    const consume = async () => {
      for await (const event of hub.events(
        'synthetic-session',
        runId,
        new AbortController().signal
      )) {
        received.push((event as { type: string }).type);
        if (received.at(-1) === 'run.completed') break;
      }
    };
    if (typeof expected === 'string') await expect(consume()).rejects.toThrow(expected);
    else {
      await consume();
      expect(received).toEqual(expected);
    }
  });

  test('releases the subscription if submission is refused', async () => {
    const host = fixture('refused-submit');
    const hub = createOxapQueryHub(host.client);
    await expect(hub.submit('synthetic-session', prompt)).rejects.toThrow(
      'synthetic submit refusal'
    );
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test('rejects an unaccepted or mis-scoped cancellation response', async () => {
    const host = fixture();
    const hub = createOxapQueryHub(host.client);
    for (const payload of [
      { accepted: false, session_id: 'synthetic-session', run_id: 'run-1' },
      { accepted: true, session_id: 'another-session', run_id: 'run-1' },
      { accepted: true, session_id: 'synthetic-session', run_id: 'another-run' },
    ]) {
      host.request.mockImplementationOnce(async () => ({ type: 'run.cancel.response', payload }));
      await expect(hub.cancel('synthetic-session', 'run-1')).rejects.toThrow(/cancel/i);
    }
    await expect(hub.cancel('synthetic-session', 'run-1')).resolves.toBeUndefined();
    expect(host.request).toHaveBeenLastCalledWith('cancel', {
      session_id: 'synthetic-session',
      request: expect.objectContaining({
        type: 'run.cancel.request',
        session_id: 'synthetic-session',
        run_id: 'run-1',
        payload: { session_id: 'synthetic-session', run_id: 'run-1' },
      }),
    });
  });

  test('rejects an overlapping submission while the first subscription is starting', async () => {
    const host = fixture();
    let finishSubscription!: (subscription: { id: number; unsubscribe(): Promise<void> }) => void;
    const subscription = new Promise<{ id: number; unsubscribe(): Promise<void> }>((resolve) => {
      finishSubscription = resolve;
    });
    const subscribe = mock(() => subscription);
    const hub = createOxapQueryHub({
      subscribe,
      request: host.request,
    } as unknown as OxapHubClient);
    const first = hub.submit('synthetic-session', prompt).catch((error: Error) => error);
    const second = hub.submit('synthetic-session', prompt).then(
      () => 'accepted',
      () => 'rejected'
    );
    const outcome = await Promise.race([
      second,
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 100)),
    ]);
    finishSubscription({ id: 3, unsubscribe: host.unsubscribe });
    await first;
    await second;
    releaseHub(hub);
    expect(outcome).toBe('rejected');
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  test('unsubscribes without submitting when closed during subscription startup', async () => {
    const host = fixture();
    let finishSubscription!: (subscription: { id: number; unsubscribe(): Promise<void> }) => void;
    const subscription = new Promise<{ id: number; unsubscribe(): Promise<void> }>((resolve) => {
      finishSubscription = resolve;
    });
    const hub = createOxapQueryHub({
      subscribe: () => subscription,
      request: host.request,
    } as unknown as OxapHubClient);
    const submission = hub.submit('synthetic-session', prompt);
    releaseHub(hub);
    finishSubscription({ id: 3, unsubscribe: host.unsubscribe });
    const failure = await submission.catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(OxapHubRequestError);
    expect((failure as Error).message).toMatch(/closed/i);
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
    expect(host.request).not.toHaveBeenCalled();
  });

  test('unsubscribes without submitting when the attempt expires during subscription startup', async () => {
    const host = fixture();
    const request = mock(async () => ({
      type: 'session.message.submit.response',
      payload: { accepted: true, session_id: 'synthetic-session', run_id: 'run-1' },
    }));
    let finishSubscription!: (subscription: { id: number; unsubscribe(): Promise<void> }) => void;
    const subscription = new Promise<{ id: number; unsubscribe(): Promise<void> }>((resolve) => {
      finishSubscription = resolve;
    });
    const hub = createOxapQueryHub({
      subscribe: () => subscription,
      request,
    } as unknown as OxapHubClient) as OxapQueryHub & {
      submit(
        session: string,
        message: SDKUserMessage,
        owner: symbol,
        isLive: () => boolean
      ): Promise<{ runId: string }>;
    };
    let live = true;
    const submission = hub.submit('synthetic-session', prompt, Symbol('attempt'), () => live);
    live = false;
    finishSubscription({ id: 3, unsubscribe: host.unsubscribe });
    await expect(submission).rejects.toThrow(/closed|expired/i);
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  test('refuses non-text input instead of silently dropping it', async () => {
    const host = fixture();
    const hub = createOxapQueryHub(host.client);
    const input = { ...prompt, message: { role: 'user', content: [{ type: 'image' }] } };
    await expect(hub.submit('synthetic-session', input as SDKUserMessage)).rejects.toThrow(/text/i);
    expect(host.operations).toEqual([]);
  });

  for (const [level, sent] of [
    ['native', 'gpt-5.5'],
    ['unavailable', undefined],
  ] as const) {
    test(`submit carries model_id only when the harness advertises model selection (${level})`, async () => {
      const host = fixture();
      const submitted: Record<string, unknown>[] = [];
      const capabilities: unknown[] = [];
      const request = host.request.getMockImplementation()!;
      host.request.mockImplementation(async (op, parameters) => {
        if (op === 'capabilities') {
          capabilities.push(parameters);
          return {
            type: 'capabilities.response',
            capability_revision: 'v1',
            payload: { features: { 'run.model_selection': { level } } },
          };
        }
        if (op === 'submit')
          submitted.push((parameters.request as { payload: Record<string, unknown> }).payload);
        return request(op, parameters);
      });
      const hub = createOxapQueryHub(host.client, {
        adapter: 'anthropic-codex',
        id: () => 'gpt-5.5',
      });
      const { runId } = await hub.submit('synthetic-session', prompt);
      for await (const event of hub.events(
        'synthetic-session',
        runId,
        new AbortController().signal
      ))
        if (event.type === 'run.completed') break;
      await hub.submit('synthetic-session', {
        ...prompt,
        uuid: '00000000-0000-4000-8000-000000000002',
      });
      expect(capabilities).toEqual([{ adapter: 'anthropic-codex' }]);
      expect(submitted.map((payload) => payload.model_id)).toEqual([sent, sent]);
    });
  }
});
